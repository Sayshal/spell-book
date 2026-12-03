import { SpellBook } from '../apps/_module.mjs';
import { FLAGS, MESSAGE_TYPES, MODULE, TEMPLATES } from '../constants.mjs';
import { getClassSpellList } from '../data/spell-list-resolver.mjs';
import { ClassRules } from '../dialogs/_module.mjs';
import { invalidateActorCaches } from '../utils/invalidation.mjs';
import { ClassManager } from './class-manager.mjs';
import { RuleSet } from './rule-set.mjs';

const { renderTemplate } = foundry.applications.handlebars;

/** @type {WeakMap<object, Function>} Per-actor debounced check to coalesce createItem + advancement triggers. */
const _debouncers = new WeakMap();

/**
 * Debounce a spellcasting-list check for an actor so multiple triggers from one operation fire once.
 * @param {object} actor - The actor document
 */
function scheduleCheck(actor) {
  if (!ATLAS.isPrimaryGM) return;
  let debounced = _debouncers.get(actor);
  if (!debounced) {
    debounced = foundry.utils.debounce(() => checkSpellcastingLists(actor), 500);
    _debouncers.set(actor, debounced);
  }
  debounced();
}

/**
 * Store default spell lists for new classes and subclasses, then whisper the GM and actor owners
 * when a spellcasting class resolves to no spell list.
 * @param {object} actor - The actor document
 */
async function checkSpellcastingLists(actor) {
  ClassManager.invalidateCache(actor);
  await RuleSet.initializeNewClasses(actor, { defaultsOnly: true });
  const classes = ClassManager.detectSpellcastingClasses(actor);
  const missing = [];
  for (const [identifier, data] of Object.entries(classes)) {
    const list = await getClassSpellList(identifier, actor);
    if (!list?.size) missing.push({ identifier, name: data.name || identifier });
  }
  const notified = new Set(actor.getFlag(MODULE.ID, FLAGS.SPELLCASTING_NOTIFIED) || []);
  const nextFlag = missing.map((c) => c.identifier);
  const unchanged = nextFlag.length === notified.size && nextFlag.every((id) => notified.has(id));
  if (!unchanged) await actor.setFlag(MODULE.ID, FLAGS.SPELLCASTING_NOTIFIED, nextFlag);
  const missingIds = new Set(nextFlag);
  const resolved = noticesFor(actor).filter((m) => {
    const classIds = m.flags[MODULE.ID].classes;
    return classIds ? classIds.every((id) => !missingIds.has(id)) : !missingIds.size;
  });
  if (resolved.length) await ChatMessage.deleteDocuments(resolved.map((m) => m.id));
  const fresh = missing.filter((c) => !notified.has(c.identifier));
  if (!fresh.length) return;
  const recipients = game.users.filter((u) => u.isGM || actor.testUserPermission(u, 'OWNER')).map((u) => u.id);
  const content = await renderTemplate(TEMPLATES.COMPONENTS.SPELLCASTING_NOTICE, { actorUuid: actor.uuid, classes: fresh });
  await ChatMessage.create({
    content,
    speaker: ChatMessage.getSpeaker({ actor }),
    whisper: recipients,
    flags: { [MODULE.ID]: { [FLAGS.MESSAGE_TYPE]: MESSAGE_TYPES.SPELLCASTING_NOTICE, classes: fresh.map((c) => c.identifier) } }
  });
  ATLAS.log(3, `Spellcasting list notice sent for ${actor.name}: ${fresh.map((c) => c.identifier).join(', ')}`);
}

/**
 * Check the parent actor when a class or subclass is added.
 * @param {object} item - The created item document
 */
export function onSpellcastingItemCreate(item) {
  if (!item.actor || (item.type !== 'class' && item.type !== 'subclass')) return;
  invalidateActorCaches(item.actor);
  scheduleCheck(item.actor);
}

/**
 * Check a newly created actor that already carries classes.
 * @param {object} actor - The created actor document
 */
export function onSpellcastingActorCreate(actor) {
  if (actor.itemTypes?.class?.length) scheduleCheck(actor);
}

/**
 * Re-check the actor after advancements apply.
 * @param {object} manager - The dnd5e advancement manager
 */
export function onAdvancementComplete(manager) {
  if (!manager?.actor) return;
  invalidateActorCaches(manager.actor);
  scheduleCheck(manager.actor);
}

/**
 * Re-check the actor when its class rules change, so a notice is removed once every listed class has a spell list.
 * @param {object} actor - The updated actor
 * @param {object} changes - The update delta
 */
export function onSpellcastingRulesUpdate(actor, changes) {
  if (foundry.utils.hasProperty(changes, `flags.${MODULE.ID}.${FLAGS.CLASS_RULES}`)) scheduleCheck(actor);
}

/**
 * Spellcasting notice messages posted for an actor.
 * @param {object} actor - The actor document
 * @returns {object[]} Chat messages
 */
function noticesFor(actor) {
  return game.messages.filter((m) => m.flags?.[MODULE.ID]?.[FLAGS.MESSAGE_TYPE] === MESSAGE_TYPES.SPELLCASTING_NOTICE && m.speaker.actor === actor.id);
}

/**
 * Remove a deleted actor's spellcasting notices.
 * @param {object} actor - The deleted actor
 */
export function onSpellcastingActorDelete(actor) {
  if (!game.user.isActiveGM) return;
  const notices = noticesFor(actor);
  if (notices.length) ChatMessage.deleteDocuments(notices.map((m) => m.id));
}

/**
 * Wire the role-aware button on spellcasting-notice whispers.
 * @param {object} message - The chat message document
 * @param {HTMLElement} html - The rendered message element
 */
export function onRenderSpellcastingNotice(message, html) {
  if (message.flags?.[MODULE.ID]?.[FLAGS.MESSAGE_TYPE] !== MESSAGE_TYPES.SPELLCASTING_NOTICE) return;
  const button = html.querySelector('.spellbook-configure');
  if (!button) return;
  const label = button.querySelector('.label');
  if (label && !game.user.isGM) label.textContent = _loc('ATLAS.Common.OpenSpellBook');
  button.addEventListener('click', async () => {
    const actor = await fromUuid(button.dataset.actorUuid);
    if (!actor) return;
    if (game.user.isGM) new ClassRules({ actor }).render(true);
    else new SpellBook({ actor }).render(true);
  });
}
