import { FLAGS, MODULE } from '../constants.mjs';
import { ClassManager, Loadouts, RuleSet, SpellDataManager, SpellManager } from '../managers/_module.mjs';
import { refreshOpenSpellBooks } from './copy-approval.mjs';

/** @type {string[]} Actor flags the cached rules, limits and spell lists are built from */
const RULE_FLAGS = [FLAGS.CLASS_RULES, FLAGS.NOTIFY_GM, FLAGS.PREPARATION_ENFORCEMENT, FLAGS.SWAP_CARRYOVER];

/**
 * Drop every cached derivation for an actor and refresh any open Spell Book.
 * @param {object} actor - The actor document
 */
export function invalidateActorCaches(actor) {
  if (!actor) return;
  RuleSet.invalidateCache(actor);
  ClassManager.invalidateCache(actor);
  SpellDataManager.invalidateCache(actor);
  SpellManager.invalidateCache(actor);
  refreshOpenSpellBooks(actor);
}

/**
 * Drop an actor's caches on every client when its class rules, overrides or loadouts change.
 * @param {object} actor - The updated actor
 * @param {object} changes - The update delta
 */
export function onActorRulesUpdate(actor, changes) {
  const flags = changes.flags?.[MODULE.ID] ?? {};
  if (RULE_FLAGS.some((key) => key in flags || `-=${key}` in flags)) invalidateActorCaches(actor);
  if (FLAGS.SPELL_LOADOUTS in flags) Loadouts.invalidateCache(actor);
}

/**
 * Refresh the open Spell Book when one of its actor's assigned spell lists passes a test.
 * @param {Function} test - Tests a spell list page UUID
 */
function refreshBookUsingList(test) {
  const actor = foundry.applications.instances.get('player-spell-book')?.actor;
  const rules = Object.values(actor?.getFlag(MODULE.ID, FLAGS.CLASS_RULES) ?? {});
  if (rules.some((rule) => [...(rule.customSpellList ?? []), ...(rule.customSubclassSpellList ?? [])].some(test))) refreshOpenSpellBooks(actor);
}

/**
 * Refresh the compendium index entry of a changed spell list. Core only does this when the journal itself changes, not one of its pages.
 * @param {object} page - The journal page
 */
export function reindexSpellPage(page) {
  const journal = page.parent;
  if (page.type === 'spells' && journal?.inCompendium && journal.collection.index.has(journal.id)) journal.collection.indexDocument(journal);
}

/**
 * Drop spell list caches when a spell list page changes, and refresh the open Spell Book if it uses that page.
 * @param {object} page - The journal page
 * @param {string} userId - Id of the user who made the change
 */
export function invalidateSpellPage(page, userId) {
  if (page.type !== 'spells') return;
  SpellDataManager.invalidateAllCaches();
  const actorId = page.flags?.[MODULE.ID]?.actorId;
  const book = foundry.applications.instances.get('player-spell-book');
  // The Spell Book reloads by itself after its own user learns or removes a spell
  if (actorId && book?.actor?.id === actorId && userId !== game.user.id) refreshOpenSpellBooks(book.actor);
  else refreshBookUsingList((uuid) => uuid === page.uuid);
}

/**
 * Catch deleted spell lists that this client no longer holds in memory: core then fires no document hook and passes no documents here.
 * @param {object} pack - The compendium collection
 * @param {object[]} documents - The changed documents
 */
export function onUpdateCompendium(pack, documents) {
  if (pack.documentName !== 'JournalEntry' || documents.length) return;
  SpellDataManager.invalidateAllCaches();
  refreshBookUsingList((uuid) => uuid.startsWith(`Compendium.${pack.collection}.`));
}
