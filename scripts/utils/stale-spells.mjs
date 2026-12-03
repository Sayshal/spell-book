import { SpellManager } from '../managers/_module.mjs';
const { DialogV2 } = foundry.applications.api;

/** @type {Set<string>} `actorId:classId:uuid` entries this client chose to keep, so the prompt does not repeat this session. */
const kept = new Set();

/**
 * The `kept` entry for one spell.
 * @param {object} actor - The actor document
 * @param {string} classId - The class identifier
 * @param {string} uuid - Spell UUID
 * @returns {string} The entry
 */
const keptKey = (actor, classId, uuid) => `${actor.id}:${classId}:${uuid}`;

/**
 * Ask whether to drop spells that are no longer on their class's spell list.
 * @param {object} actor - The actor document
 * @param {Map<string, string[]>} staleByClass - Stale spell UUIDs keyed by class identifier
 * @param {string} body - Localization key for the dialog text
 * @param {object} [renderOptions] - Dialog render options
 * @returns {Promise<boolean>} Whether the user chose to remove them
 */
async function confirmRemoval(actor, staleByClass, body, renderOptions) {
  const sections = [];
  for (const [classId, uuids] of staleByClass) {
    const names = uuids.map((uuid) => fromUuidSync(uuid)?.name ?? uuid).sort((a, b) => a.localeCompare(b, game.i18n.lang));
    sections.push(`<p><strong>${actor.spellcastingClasses?.[classId]?.name ?? classId}</strong></p><ul>${names.map((n) => `<li>${foundry.utils.escapeHTML(n)}</li>`).join('')}</ul>`);
  }
  const remove = await DialogV2.confirm({
    classes: ['spell-book'],
    window: { icon: 'fas fa-broom', title: 'SPELLBOOK.Stale.Title' },
    content: `<p>${_loc(body)}</p>${sections.join('')}`,
    yes: { label: 'SPELLBOOK.Stale.Remove', icon: 'fas fa-trash' },
    no: { label: 'SPELLBOOK.Stale.Keep', icon: 'fas fa-check' },
    rejectClose: false,
    renderOptions
  });
  if (!remove) for (const [classId, uuids] of staleByClass) for (const uuid of uuids) kept.add(keptKey(actor, classId, uuid));
  return !!remove;
}

/**
 * Offer to unprepare spells that are no longer on their class's spell list.
 * @param {object} actor - The actor document
 * @param {string[]} classIds - Class identifiers to check
 * @param {object} [renderOptions] - Dialog render options
 * @returns {Promise<string[]>} Class identifiers whose prepared spells changed
 */
export async function offerStalePreparedRemoval(actor, classIds, renderOptions) {
  const staleByClass = new Map();
  for (const classId of classIds) {
    const prepared = SpellManager.getPreparedUuids(actor, classId);
    const stale = (await SpellManager.staleUuids(actor, classId, prepared)).filter((uuid) => !kept.has(keptKey(actor, classId, uuid)));
    if (stale.length) staleByClass.set(classId, stale);
  }
  if (!staleByClass.size || !(await confirmRemoval(actor, staleByClass, 'SPELLBOOK.Stale.PreparedBody', renderOptions))) return [];
  for (const [classId, stale] of staleByClass) {
    const keep = SpellManager.getPreparedUuids(actor, classId).filter((uuid) => !stale.includes(uuid));
    await SpellManager.savePreparedUuids(actor, classId, keep, { override: true });
  }
  return [...staleByClass.keys()];
}

/**
 * Before applying a loadout, offer to drop its spells that are no longer on the class's spell list.
 * @param {object} actor - The actor document
 * @param {string} classId - The class identifier
 * @param {string[]} uuids - The loadout's spell UUIDs
 * @returns {Promise<string[]>} The UUIDs to apply
 */
export async function pruneStaleLoadout(actor, classId, uuids) {
  const stale = (await SpellManager.staleUuids(actor, classId, uuids)).filter((uuid) => !kept.has(keptKey(actor, classId, uuid)));
  if (!stale.length || !(await confirmRemoval(actor, new Map([[classId, stale]]), 'SPELLBOOK.Stale.LoadoutBody'))) return uuids;
  return uuids.filter((uuid) => !stale.includes(uuid));
}
