import { LevelUpAssist, PartyCoordinator, SpellBook } from './apps/_module.mjs';
import { MODULE, SETTINGS, TEMPLATES } from './constants.mjs';
import { fetchAllSpells, findAllSpellLists, getEligibleSpellPacks, syncGrantedSpellList as syncGrantedList } from './data/_module.mjs';
import { buildClassSpellKey } from './data/class-spell-key.mjs';
import { ClassRules, LoadoutSelector } from './dialogs/_module.mjs';
import { ClassManager, PartyMode, RuleSet, SpellManager, WizardBook } from './managers/_module.mjs';
import { extractSpellFilterData } from './ui/_module.mjs';

const { DialogV2 } = foundry.applications.api;

/**
 * Prompt the GM to purge all Spell Book flags and module-flagged items from one or all eligible actors.
 * @returns {Promise<void>}
 */
export async function flagPurge() {
  const eligible = game.actors.filter((a) => a.hasPlayerOwner && Object.keys(a.spellcastingClasses || {}).length > 0).sort((a, b) => a.name.localeCompare(b.name));
  if (!eligible.length) {
    ui.notifications.warn('SPELLBOOK.API.FlagPurge.NoEligible', { localize: true });
    return;
  }
  const options = [`<option value="all">${_loc('SPELLBOOK.API.FlagPurge.AllEligible')}</option>`, ...eligible.map((a) => `<option value="${a.id}">${a.name}</option>`)].join('');
  const content = `<form class="flag-purge-dialog"><p><strong>${_loc('SPELLBOOK.API.FlagPurge.Warning')}</strong></p><div class="form-group"><label for="flag-purge-actor">${_loc('ATLAS.Common.SelectActor')}</label><select id="flag-purge-actor" name="actorId">${options}</select></div><p class="warning-text">${_loc('SPELLBOOK.API.FlagPurge.Irreversible')}</p></form>`;
  const actorId = await DialogV2.wait({
    classes: ['spell-book'],
    window: { icon: 'fas fa-trash', title: 'SPELLBOOK.API.FlagPurge.Title', resizable: false },
    position: { width: 'auto', height: 'auto' },
    content,
    buttons: [
      { icon: 'fas fa-trash', label: 'ATLAS.Common.Confirm', action: 'confirm', callback: (_event, button) => new FormData(button.form).get('actorId') },
      { icon: 'fas fa-times', label: 'ATLAS.Common.Cancel', action: 'cancel' }
    ],
    default: 'cancel',
    rejectClose: false
  });
  if (!actorId || actorId === 'cancel') return;
  const targets = actorId === 'all' ? eligible : [game.actors.get(actorId)].filter(Boolean);
  let purged = 0;
  for (const actor of targets) {
    try {
      const flags = actor.flags[MODULE.ID] || {};
      for (const key of Object.keys(flags)) await actor.unsetFlag(MODULE.ID, key);
      const itemIds = actor.items.filter((item) => item.flags?.[MODULE.ID]).map((item) => item.id);
      if (itemIds.length) await actor.deleteEmbeddedDocuments('Item', itemIds);
      purged++;
    } catch (error) {
      ATLAS.log(1, `Flag purge failed for actor "${actor.name}"`, error);
    }
  }
  ui.notifications.info(_loc('SPELLBOOK.API.FlagPurge.Success', { count: purged }));
}

/**
 * Whether at least one visible Item compendium that can carry spells is enabled as a
 * dnd5e Compendium Browser source. Used by external integrations to short-circuit
 * a handoff when there is nothing for Spell Book to render.
 * @returns {boolean} `true` when at least one eligible spell pack is visible to the player.
 */
export function hasConfiguredCompendiums() {
  return getEligibleSpellPacks().length > 0;
}

/**
 * Open the per-actor Class Rules configuration dialog.
 * @param {foundry.documents.Actor} actor Target actor whose class rules will be configured.
 * @param {object} [options] Callback configuration.
 * @param {Function} [options.onSave] Invoked after the dialog's save submit completes.
 * @param {Function} [options.onCancel] Invoked when the dialog closes without saving.
 * @returns {ClassRules|null} The rendered ClassRules app, or null when the actor is invalid.
 */
export function openClassRulesForActor(actor, { onSave, onCancel } = {}) {
  if (!actor) return null;
  const app = new ClassRules({ actor, onSave, onCancel });
  app.render({ force: true });
  return app;
}

/**
 * Open the Spell Book directly for the given actor.
 * @param {foundry.documents.Actor} actor Target spellcasting actor.
 * @returns {Promise<?SpellBook>} Rendered Spell Book app, or null when the actor is invalid.
 */
export async function openSpellBookForActor(actor) {
  if (!actor) return null;
  await SpellManager.handleSpellbookOpen(actor);
  const app = new SpellBook({ actor });
  app.render({ force: true });
  return app;
}

/**
 * Open the Party Coordinator for an explicit roster.
 * @param {object[]|object} actors Spellcaster actors, or a group actor whose members are resolved.
 * @param {object} [options] Open options.
 * @param {object} [options.groupActor] Group actor supplying the window's title context.
 * @returns {PartyCoordinator|null} Rendered coordinator, or null when no spellcasters resolve.
 */
export function openPartyCoordinator(actors, { groupActor = null } = {}) {
  const group = actors?.type === 'group' ? actors : null;
  const roster = group ? PartyMode.getPartyActors(group) : Array.isArray(actors) ? actors.filter((actor) => PartyMode.isSpellcaster(actor)) : [];
  if (!roster.length) return null;
  const app = new PartyCoordinator({ groupActor: groupActor || group, partyActors: roster });
  app.render({ force: true });
  return app;
}

/**
 * Open the Spell Book for the currently selected token's actor.
 * @returns {Promise<void>}
 */
export async function spellBookQuickAccess() {
  const token = canvas.tokens?.controlled[0];
  if (!token) {
    ui.notifications.warn('SPELLBOOK.API.QuickAccess.NoToken', { localize: true });
    return;
  }
  const actor = token.actor;
  if (!actor) {
    ui.notifications.warn('SPELLBOOK.API.QuickAccess.NoActor', { localize: true });
    return;
  }
  if (!actor.items.some((item) => item.type === 'spell')) {
    ui.notifications.info(_loc('SPELLBOOK.API.QuickAccess.NoSpells', { name: actor.name }));
    return;
  }
  await SpellManager.handleSpellbookOpen(actor);
  new SpellBook({ actor }).render({ force: true });
}

/**
 * Post a chat card summarizing spell-slot usage for the selected token's actor.
 * @returns {Promise<void>}
 */
export async function spellSlotTracker() {
  const token = canvas.tokens?.controlled[0];
  if (!token) {
    ui.notifications.warn('SPELLBOOK.API.SlotTracker.NoToken', { localize: true });
    return;
  }
  const actor = token.actor;
  if (!actor) {
    ui.notifications.warn('SPELLBOOK.API.SlotTracker.NoActor', { localize: true });
    return;
  }
  const spellcasting = actor.system.spells;
  if (!spellcasting) {
    ui.notifications.info(_loc('SPELLBOOK.API.SlotTracker.NoSpellcasting', { name: actor.name }));
    return;
  }
  const rows = [];
  for (const [key, slot] of Object.entries(spellcasting)) {
    if (key === 'spell0' || !(slot?.max > 0)) continue;
    const used = slot.max - slot.value;
    rows.push(`<tr><td>${slot.label}</td><td>${used}/${slot.max}</td><td>${slot.value}</td></tr>`);
  }
  if (!rows.length) {
    ui.notifications.info(_loc('SPELLBOOK.API.SlotTracker.NoSlots', { name: actor.name }));
    return;
  }
  const lvl = _loc('DND5E.Level');
  const usedLabel = _loc('SPELLBOOK.API.SlotTracker.Used');
  const remaining = _loc('SPELLBOOK.API.SlotTracker.Remaining');
  const header = await foundry.applications.handlebars.renderTemplate(TEMPLATES.COMPONENTS.CARD_HEADER, { icon: 'fa-wand-sparkles', title: _loc('SPELLBOOK.API.SlotTracker.ChatTitle') });
  const content = `<div class="spell-book-chat-message sb-card">
    ${header}
    <div class="sb-card-body"><table class="sb-card-table"><tr><th>${lvl}</th><th>${usedLabel}</th><th>${remaining}</th></tr>${rows.join('')}</table></div>
  </div>`;
  await ChatMessage.create({ user: game.user.id, speaker: ChatMessage.getSpeaker({ actor }), content });
}

/**
 * Scan every item compendium for spell-scroll consumables and display the results in a dialog.
 * @returns {Promise<void>}
 */
export async function scrollScanner() {
  const scanning = ui.notifications.info('SPELLBOOK.API.ScrollScanner.Scanning', { localize: true, permanent: true });
  const scrolls = [];
  const itemPacks = Array.from(game.packs).filter((p) => p.metadata.type === 'Item');
  for (const pack of itemPacks) {
    try {
      const index = await pack.getIndex();
      const consumables = index.filter((item) => item.type === 'consumable');
      for (const consumable of consumables) {
        try {
          const doc = await fromUuid(consumable.uuid);
          if (doc?.system?.type?.value === 'scroll') scrolls.push({ name: doc.name, uuid: consumable.uuid, source: pack.metadata.label || pack.collection });
        } catch (error) {
          ATLAS.log(2, `Scroll scanner: failed to load consumable ${consumable.uuid}`, error);
        }
      }
    } catch (error) {
      ATLAS.log(2, `Scroll scanner: failed to process pack ${pack.collection}`, error);
    }
  }
  scrolls.sort((a, b) => a.name.localeCompare(b.name));
  scanning.remove();
  if (!scrolls.length) {
    ui.notifications.info('SPELLBOOK.API.ScrollScanner.None', { localize: true });
    return;
  }
  const rows = scrolls.map((s) => `<tr><td>${s.name}</td><td>${s.uuid}</td></tr>`).join('');
  const header = _loc('SPELLBOOK.API.ScrollScanner.Found', { count: scrolls.length });
  const nameCol = _loc('SPELLBOOK.API.ScrollScanner.NameColumn');
  const uuidCol = _loc('SPELLBOOK.API.ScrollScanner.UuidColumn');
  const content = `<div class="scroll-scanner"><p>${header}</p><table><thead><tr><th>${nameCol}</th><th>${uuidCol}</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  const result = await DialogV2.wait({
    classes: ['spell-book'],
    window: { icon: 'fas fa-scroll', title: 'SPELLBOOK.API.ScrollScanner.Title', resizable: true },
    position: { width: 800, height: 600 },
    content,
    buttons: [
      { icon: 'fas fa-copy', label: 'SPELLBOOK.API.ScrollScanner.CopyToConsole', action: 'copy' },
      { icon: 'fas fa-times', label: 'ATLAS.Common.Close', action: 'close' }
    ],
    default: 'close',
    rejectClose: false
  });
  if (result === 'copy') {
    console.log(scrolls.map((s) => `${s.name} (${s.uuid}) - ${s.source}`).join('\n'));
    ui.notifications.info('SPELLBOOK.API.ScrollScanner.CopiedToConsole', { localize: true });
  }
}

/**
 * Find all spells across item compendiums that aren't referenced by any discoverable spell list.
 * @returns {Promise<void>}
 */
export async function spellsNotInLists() {
  const scanning = ui.notifications.info('SPELLBOOK.API.SpellsNotInLists.Scanning', { localize: true, permanent: true });
  const allSpells = new Set();
  for (const pack of Array.from(game.packs).filter((p) => p.metadata.type === 'Item')) {
    try {
      const index = await pack.getIndex();
      for (const entry of index.filter((item) => item.type === 'spell')) allSpells.add(entry.uuid);
    } catch (error) {
      ATLAS.log(2, `Spells-not-in-lists: failed to index pack ${pack.collection}`, error);
    }
  }
  const spellLists = await findAllSpellLists();
  const inLists = new Set();
  for (const list of spellLists) for (const uuid of list.system?.spells ?? []) inLists.add(uuid);
  const missing = [];
  for (const uuid of allSpells) {
    if (inLists.has(uuid)) continue;
    try {
      const spell = await fromUuid(uuid);
      if (spell) missing.push({ name: spell.name, uuid, source: spell.pack || _loc('ATLAS.Common.UnknownSource') });
    } catch (error) {
      ATLAS.log(2, `Spells-not-in-lists: failed to load spell ${uuid}`, error);
    }
  }
  missing.sort((a, b) => a.name.localeCompare(b.name));
  scanning.remove();
  if (!missing.length) {
    ui.notifications.info('SPELLBOOK.API.SpellsNotInLists.AllCovered', { localize: true });
    return;
  }
  const rows = missing.map((s) => `<tr><td>${s.name}</td><td>${s.source}</td></tr>`).join('');
  const header = _loc('SPELLBOOK.API.SpellsNotInLists.Found', { count: missing.length });
  const nameCol = _loc('SPELLBOOK.API.SpellsNotInLists.NameColumn');
  const sourceCol = _loc('ATLAS.Common.Source');
  const content = `<div class="spells-not-in-lists"><p>${header}</p><table><thead><tr><th>${nameCol}</th><th>${sourceCol}</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  const result = await DialogV2.wait({
    classes: ['spell-book'],
    window: { icon: 'fas fa-search', title: 'SPELLBOOK.API.SpellsNotInLists.Title', resizable: true },
    position: { width: 800, height: 600 },
    content,
    buttons: [
      { icon: 'fas fa-copy', label: 'SPELLBOOK.API.SpellsNotInLists.CopyToConsole', action: 'copy' },
      { icon: 'fas fa-times', label: 'ATLAS.Common.Close', action: 'close' }
    ],
    default: 'close',
    rejectClose: false
  });
  if (result === 'copy') {
    console.log(missing.map((s) => `${s.name} (${s.uuid})`).join('\n'));
    ui.notifications.info('SPELLBOOK.API.SpellsNotInLists.CopiedToConsole', { localize: true });
  }
}

/**
 * Dump spell index entries matching a name into the console with key fields for diagnosis.
 * @param {string} name - Spell name (case-insensitive, substring match)
 * @returns {Promise<object[]>} Matching entries (also logged)
 */
export async function debugSpell(name) {
  const all = await fetchAllSpells();
  const needle = String(name || '').toLowerCase();
  const matches = all.filter((s) => s.name?.toLowerCase().includes(needle));
  const summary = matches.map((s) => ({
    name: s.name,
    uuid: s.uuid,
    compendiumSource: s._stats?.compendiumSource,
    sourceBook: s.system?.source?.book,
    sourceCustom: s.system?.source?.custom,
    level: s.system?.level,
    school: s.system?.school,
    properties: Array.from(s.system?.properties ?? []),
    materials: s.system?.materials,
    filterData: extractSpellFilterData(s)
  }));
  ATLAS.log(3, `Matches for "${name}"`, summary);
  return summary;
}

/**
 * Learn the spell a scroll is linked to and add it to the actor's wizard spellbook.
 * @param {object} actor - The actor owning the scroll
 * @param {string} classId - The wizard-enabled class identifier
 * @param {object} scrollItem - The scroll item on the actor
 * @param {object} [options] - Learn options
 * @param {boolean} [options.consume] - Override the consume-scrolls setting
 * @returns {Promise<boolean>} Whether the spell was learned
 */
export async function learnFromScroll(actor, classId, scrollItem, options = {}) {
  if (!actor || !classId || !scrollItem) return false;
  return WizardBook.learnFromScroll(actor, classId, scrollItem, options);
}

/**
 * Get the cost to learn a spell for an actor, accounting for the remaining free-spell pool.
 * @param {object} actor - The actor document
 * @param {string} classId - The wizard-enabled class identifier
 * @param {object} spell - The spell document
 * @returns {Promise<object|null>} { cost, isFree } or null on invalid input
 */
export async function getSpellLearningCost(actor, classId, spell) {
  if (!actor || !classId || !spell) return null;
  return WizardBook.getCopyingCost(actor, classId, spell);
}

/**
 * Create or update the actor's list of granted spells.
 * @param {object} actor - The actor document
 * @returns {Promise<object|null>} The granted list page, or null when there are no granted spells or the user is not a GM
 */
export async function syncGrantedSpellList(actor) {
  return syncGrantedList(actor, { create: true });
}

/**
 * Set the spell lists a class draws from on an actor.
 * @param {object} actor - The actor document
 * @param {string} classIdentifier - The class identifier
 * @param {string[]} uuids - Spell list page UUIDs
 * @returns {Promise<boolean>} True if the rules were updated, false if cancelled
 */
export async function setClassSpellLists(actor, classIdentifier, uuids) {
  if (!actor || !classIdentifier || !Array.isArray(uuids)) return false;
  return RuleSet.updateClassRules(actor, classIdentifier, { customSpellList: uuids });
}

/**
 * Find a spell list page by UUID, display name (case-insensitive), or system identifier and type.
 * Name and identifier lookups skip hidden and granted lists, and prefer modified, custom or merged copies over stock lists.
 * @param {string|{identifier: string, type: string}} query - Page UUID, list name, or { identifier, type }
 * @returns {Promise<object|null>} The matching spell list page, or null
 */
export async function getSpellList(query) {
  if (!query) return null;
  if (typeof query === 'string' && foundry.utils.parseUuid(query)?.type === 'JournalEntryPage') {
    const page = await fromUuid(query);
    return page?.type === 'spells' ? page : null;
  }
  const hiddenLists = game.settings.get(MODULE.ID, SETTINGS.HIDDEN_SPELL_LISTS) || [];
  const matches =
    typeof query === 'string' ? (list) => list.name.toLowerCase() === query.toLowerCase() : (list) => list.identifier === query.identifier && (!query.type || list.system?.type === query.type);
  const candidates = (await findAllSpellLists()).filter((list) => !list.isGranted && !hiddenLists.includes(list.uuid) && matches(list));
  const match = candidates.find((list) => list.isModified || list.isCustom || list.isMerged) ?? candidates[0];
  return match ? fromUuid(match.uuid) : null;
}

/**
 * Set the subclass spell lists a class draws from on an actor.
 * @param {object} actor - The actor document
 * @param {string} classIdentifier - The class identifier
 * @param {string[]} uuids - Spell list page UUIDs
 * @returns {Promise<boolean>} True if the rules were updated, false if cancelled
 */
export async function setSubclassSpellLists(actor, classIdentifier, uuids) {
  if (!actor || !classIdentifier || !Array.isArray(uuids)) return false;
  return RuleSet.updateClassRules(actor, classIdentifier, { customSubclassSpellList: uuids });
}

/**
 * Check a proposed prepared set for one class with the referee, without saving.
 * @param {object} actor - The actor document
 * @param {string} classIdentifier - The class identifier
 * @param {string[]} uuids - Spell UUIDs to prepare
 * @returns {Promise<object>} The referee receipt
 */
export async function evaluatePreparation(actor, classIdentifier, uuids) {
  return SpellManager.review(
    actor,
    classIdentifier,
    uuids.map((uuid) => buildClassSpellKey(classIdentifier, uuid))
  );
}

/**
 * Save a prepared set for one class through the referee's save gate.
 * @param {object} actor - The actor document
 * @param {string} classIdentifier - The class identifier
 * @param {string[]} uuids - Spell UUIDs to prepare
 * @param {object} [options] - Save options
 * @param {boolean} [options.override] - Save even when the referee objects
 * @returns {Promise<object>} `{blocked, receipt}` or `{changes, receipt}`
 */
export async function savePreparedSpells(actor, classIdentifier, uuids, { override = false } = {}) {
  return SpellManager.savePreparedUuids(actor, classIdentifier, uuids, { override });
}

/**
 * Credit a class's swap allowance, e.g. when another module handles rests.
 * @param {object} actor - The actor document
 * @param {string} classIdentifier - The class identifier
 * @param {string} trigger - 'levelUp', 'longRest' or 'shortRest'
 * @param {object} [options] - `{ level, restId }`
 * @returns {Promise<object|null>} The written allowance, or null when nothing changed
 */
export async function creditAllowance(actor, classIdentifier, trigger, options = {}) {
  return SpellManager.creditAllowance(actor, classIdentifier, trigger, options);
}

/** Wire up the public API surface and expose it on the SPELLBOOK global. */
export function exposeApi() {
  const api = {
    creditAllowance,
    evaluatePreparation,
    flagPurge,
    getSpellLearningCost,
    getSpellList,
    hasConfiguredCompendiums,
    learnFromScroll,
    openClassRulesForActor,
    openPartyCoordinator,
    openSpellBookForActor,
    savePreparedSpells,
    setClassSpellLists,
    setSubclassSpellLists,
    spellBookQuickAccess,
    spellSlotTracker,
    scrollScanner,
    spellsNotInLists,
    syncGrantedSpellList,
    debugSpell
  };
  globalThis.SPELLBOOK = { api, managers: { ClassManager, RuleSet, SpellManager, WizardBook }, apps: { ClassRules, LevelUpAssist, LoadoutSelector, SpellBook } };
  game.modules.get(MODULE.ID).api = api;
  ATLAS.log(3, 'Module API registered');
}
