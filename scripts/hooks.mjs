import { onAssistAdvancement, promptPendingAssist, SpellBook, SpellListManager } from './apps/_module.mjs';
import { HOOKS, MODULE, QUERIES, SETTINGS, SWAP_MODES } from './constants.mjs';
import { ensureUserSpellDataPages, invalidateTargetUserCache, invalidateUserSpellDataCache } from './data/_module.mjs';
import { initializePeddler, onRenderScrollPurchase, onSpellLearned, onTidy5eGroupSheetRender, onTidy5eQuadroneRender, onTidy5eRender, registerDowntimeNote } from './integrations/_module.mjs';
import { SpellManager } from './managers/_module.mjs';
import {
  onAdvancementComplete,
  onRenderSpellcastingNotice,
  onSpellcastingActorCreate,
  onSpellcastingActorDelete,
  onSpellcastingItemCreate,
  onSpellcastingRulesUpdate
} from './managers/spellcasting-notice.mjs';
import { DescriptionInjector } from './ui/_module.mjs';
import {
  invalidateActorCaches,
  invalidateSpellPage,
  onActorRulesUpdate,
  onActorSheetRender,
  onCompendiumDirectoryRender,
  onGroupActorRender,
  onRenderPrepApproval,
  onRestCompleted,
  onRestSwapQuery,
  onUpdateActor,
  onUpdateCompendium,
  reindexSpellPage
} from './utils/_module.mjs';

/** Register all hooks for the Spell Book module. */
export function registerHooks() {
  Hooks.on('renderActorSheetV2', onActorSheetRender);
  Hooks.on('renderActorSheetV2', (_app, _element, data) => data.actor && promptPendingAssist(data.actor));
  Hooks.on('renderGroupActorSheet', onGroupActorRender);
  Hooks.on('renderCompendiumDirectory', onCompendiumDirectoryRender);
  Hooks.on('dnd5e.restCompleted', onRestCompleted);
  CONFIG.queries[QUERIES.REST_SWAP_PROMPT] = onRestSwapQuery;
  if (game.modules.get('tidy5e-sheet')?.active) {
    Hooks.on('tidy5e-sheet.renderActorSheet', onTidy5eRender);
    Hooks.on('renderTidy5eCharacterSheet', onTidy5eRender);
    Hooks.on('renderTidy5eCharacterSheetQuadrone', onTidy5eQuadroneRender);
    Hooks.on('renderTidy5eGroupSheetQuadrone', onTidy5eGroupSheetRender);
  }
  for (const action of ['create', 'update', 'delete']) Hooks.on(`${action}JournalEntryPage`, reindexSpellPage);
  Hooks.on('createJournalEntryPage', (page, _options, userId) => invalidateSpellPage(page, userId));
  Hooks.on('updateJournalEntryPage', (page, changes, _options, userId) => {
    if (changes.system?.spells || changes.system?.identifier || changes.flags) invalidateSpellPage(page, userId);
  });
  Hooks.on('deleteJournalEntryPage', (page, _options, userId) => invalidateSpellPage(page, userId));
  Hooks.on('deleteJournalEntry', (journal, _options, userId) => {
    for (const page of journal.pages) invalidateSpellPage(page, userId);
  });
  Hooks.on('updateCompendium', onUpdateCompendium);
  Hooks.on('updateItem', DescriptionInjector.onUpdateItem.bind(DescriptionInjector));
  Hooks.on('createItem', DescriptionInjector.onCreateItem.bind(DescriptionInjector));
  Hooks.on('createItem', onSpellcastingItemCreate);
  Hooks.on('createActor', onSpellcastingActorCreate);
  Hooks.on('createUser', ensureUserSpellDataPages);
  Hooks.on('preUpdateItem', (item, changes, options) => {
    if (item.type === 'class' && changes.system?.levels !== undefined) options.spellBookPreviousLevel = item.system.levels;
  });
  Hooks.on('updateItem', (item, changes, options, userId) => {
    if (!item.actor || (item.type !== 'class' && item.type !== 'subclass') || changes.system?.levels === undefined) return;
    invalidateActorCaches(item.actor);
    if (item.type === 'class' && userId === game.user.id) {
      SpellManager.creditAllowance(item.actor, item.identifier, SWAP_MODES.LEVEL_UP, { level: item.system.levels, previousLevel: options.spellBookPreviousLevel });
    }
  });
  Hooks.on('createItem', (item) => {
    if (item.actor && item.effects.size) invalidateActorCaches(item.actor);
  });
  Hooks.on('deleteItem', (item) => {
    if (item.actor && (item.type === 'class' || item.type === 'subclass' || item.effects.size)) invalidateActorCaches(item.actor);
  });
  const invalidateFromEffect = (effect) => {
    const actor = effect.parent?.actor ?? effect.parent;
    if (actor?.documentName === 'Actor') invalidateActorCaches(actor);
  };
  Hooks.on('createActiveEffect', invalidateFromEffect);
  Hooks.on('updateActiveEffect', invalidateFromEffect);
  Hooks.on('deleteActiveEffect', invalidateFromEffect);
  Hooks.on('dnd5e.advancementManagerComplete', onAdvancementComplete);
  Hooks.on('dnd5e.advancementManagerComplete', onAssistAdvancement);
  Hooks.on('renderChatMessageHTML', (_message, html) => {
    if (html.querySelector('.sb-card')) html.classList.add('sb-message');
  });
  Hooks.on('renderChatMessageHTML', onRenderSpellcastingNotice);
  Hooks.on('renderChatMessageHTML', onRenderPrepApproval);
  Hooks.on('updateActor', onActorRulesUpdate);
  Hooks.on('updateActor', onUpdateActor);
  Hooks.on('updateActor', onSpellcastingRulesUpdate);
  Hooks.on('deleteActor', onSpellcastingActorDelete);
  Hooks.on('updateActor', (actor, changes) => {
    if ('ownership' in changes) invalidateTargetUserCache(actor.id);
  });
  Hooks.on('updateUser', (_user, changes) => {
    if ('character' in changes) invalidateTargetUserCache();
  });
  Hooks.on('deleteUser', (user) => {
    invalidateTargetUserCache();
    invalidateUserSpellDataCache(user.id);
  });
  Hooks.on(HOOKS.SPELL_LEARNED, onSpellLearned);
  registerDowntimeNote();
  if (game.modules.get('peddler')?.active) {
    initializePeddler();
    Hooks.on('renderChatMessageHTML', onRenderScrollPurchase);
  }
  Hooks.once('setup', () => {
    SpellBook.DEFAULT_OPTIONS.position = game.settings.get(MODULE.ID, SETTINGS.SPELL_BOOK_POSITION) ?? { height: 850, width: 700, left: 300, top: 100 };
    SpellListManager.DEFAULT_OPTIONS.position = game.settings.get(MODULE.ID, SETTINGS.SPELL_LIST_MANAGER_POSITION) ?? { height: 800, width: 1100, left: 200, top: 80 };
  });
  ATLAS.log(3, 'Hooks registered');
}
