import { LevelUpAssist, PartyCoordinator, SpellBook, SpellListManager } from '../apps/_module.mjs';
import { ASSETS, MODULE, QUERIES, SETTINGS, SWAP_MODES, TEMPLATES } from '../constants.mjs';
import { PartyMode, SpellManager } from '../managers/_module.mjs';
const { DialogV2 } = foundry.applications.api;
const { renderTemplate } = foundry.applications.handlebars;

/**
 * Check whether an actor has any spellcasting classes.
 * @param {object} actor - The actor to check
 * @returns {boolean} True if the actor has at least one spellcasting class
 */
export const hasSpellcastingClasses = (actor) => !foundry.utils.isEmpty(actor?.spellcastingClasses);

/**
 * Inject a button into a rendered sheet, guarded by anchor resolution and duplicate detection.
 * @param {object} config - Button injection configuration
 * @param {HTMLElement} config.element - The sheet root element
 * @param {string} config.anchor - CSS selector for the element the button is inserted relative to
 * @param {'afterend'|'beforebegin'|'afterbegin'|'beforeend'} [config.position] - Insertion position (default 'afterend')
 * @param {string} [config.dedupeSelector] - CSS selector used to detect a pre-existing button
 * @param {Function} config.factory - Factory that builds the button element
 * @returns {boolean} Whether the button was added
 */
export function tryAddButton({ element, anchor, position = 'afterend', dedupeSelector, factory }) {
  const anchorElement = element.querySelector(anchor);
  if (!anchorElement) {
    ATLAS.log(2, `Sheet button not added; anchor "${anchor}" is not present`);
    return false;
  }
  if (dedupeSelector && element.querySelector(dedupeSelector)) return false;
  const button = factory();
  anchorElement.insertAdjacentElement(position, button);
  return true;
}

/**
 * Shared click handler that opens the Spell Book for an actor with long-rest state management.
 * @param {Event} event - The click event
 * @param {object} actor - The actor whose spell book should open
 * @returns {Promise<void>}
 */
async function openSpellBook(event, actor) {
  event.preventDefault();
  const button = event.currentTarget;
  const icon = button.querySelector('img.spell-book-icon');
  icon?.classList.add('fa-spin');
  button.disabled = true;
  try {
    await SpellManager.handleSpellbookOpen(actor);
    const windowId = actor.sheet?.window?.windowId;
    const renderOptions = windowId ? { force: true, window: { windowId } } : { force: true };
    new SpellBook({ actor }).render(renderOptions);
  } catch (error) {
    ATLAS.log(1, 'Failed to open spell book from sheet button', error);
  } finally {
    icon?.classList.remove('fa-spin');
    button.disabled = false;
  }
}

/**
 * Build a Spell Book button for a character sheet.
 * @param {object} actor - The owning actor
 * @param {object} config - Button configuration
 * @param {string} config.className - CSS classes (sheet-specific)
 * @param {boolean} [config.classicTooltip] - Use `title` + `tabindex=-1` instead of `data-tooltip`/`aria-label`
 * @returns {HTMLElement} The button element
 */
export function createSpellBookButton(actor, { className, classicTooltip = false }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  const label = _loc('ATLAS.Common.OpenSpellBook');
  if (classicTooltip) {
    button.title = label;
    button.setAttribute('tabindex', '-1');
  } else {
    button.setAttribute('data-tooltip', label);
    button.setAttribute('aria-label', label);
  }
  button.innerHTML = `<img src="${ASSETS.MODULE_ICON}" alt="${label}" class="spell-book-icon">`;
  button.addEventListener('click', (event) => openSpellBook(event, actor));
  return button;
}

/**
 * Build a Party Coordinator button for a group sheet.
 * @param {object} config - Button configuration
 * @param {object} config.groupActor - The group actor
 * @param {object[]} config.partyActors - Spellcaster members
 * @param {string} config.className - CSS classes (sheet-specific)
 * @returns {HTMLElement} The button element
 */
export function createPartyButton({ groupActor, partyActors, className }) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  const label = _loc('SPELLBOOK.Party.OpenPartySpellPool');
  button.setAttribute('data-tooltip', label);
  button.setAttribute('aria-label', label);
  button.innerHTML = `<img src="${ASSETS.MODULE_ICON}" alt="${label}" class="spell-book-icon">`;
  button.addEventListener('click', (event) => {
    event.preventDefault();
    new PartyCoordinator({ groupActor, partyActors }).render({ force: true });
  });
  return button;
}

/**
 * Prompt to open the Spell Book after a rest credited swaps.
 * @param {object} actor - The resting actor
 * @param {object} prompt - Prompt data
 * @param {boolean} prompt.longRest - Whether the rest was a long rest
 * @param {Array<{name: string, line: string}>} prompt.lines - One budget line per class
 * @param {string[]} prompt.assistClasses - Classes the rest Assist button opens
 * @param {number} prompt.swaps - Swaps those classes can make
 * @returns {Promise<void>}
 */
async function promptRestSwap(actor, { longRest, lines, assistClasses, swaps }) {
  if (game.settings.get(MODULE.ID, SETTINGS.DISABLE_LONG_REST_SWAP_PROMPT)) {
    ui.notifications.info(_loc('SPELLBOOK.LongRest.SwapAvailableNotification', { name: actor.name, classes: lines.map((l) => l.name).join(', ') }));
    return;
  }
  const rest = longRest ? 'LongRest' : 'ShortRest';
  const content = await renderTemplate(TEMPLATES.DIALOGS.LONG_REST_SWAP, { intro: `SPELLBOOK.${rest}.SwapPromptIntro`, lines });
  const assistLabel = _loc(`SPELLBOOK.Assist.RestButton.${game.i18n.pluralRules.select(swaps)}`, { count: swaps });
  const result = await DialogV2.wait({
    classes: ['spell-book', 'assist-prompt'],
    content,
    window: { icon: 'fas fa-bed', title: `SPELLBOOK.${rest}.SwapTitle`, resizable: false },
    position: { width: 450, height: 'auto' },
    buttons: [
      ...(assistClasses.length ? [{ icon: 'fas fa-wand-sparkles', label: assistLabel, action: 'assist' }] : []),
      { icon: 'fas fa-book', label: 'ATLAS.Common.OpenSpellBook', action: 'confirm' },
      { icon: 'fas fa-times', label: 'SPELLBOOK.LongRest.SwapCancel', action: 'cancel' }
    ],
    default: 'cancel',
    rejectClose: false
  });
  if (result === 'assist') LevelUpAssist.open(actor, assistClasses, 'rest');
  if (result !== 'confirm') return;
  await SpellManager.handleSpellbookOpen(actor);
  new SpellBook({ actor }).render({ force: true });
}

/**
 * Add the Spell Book button to a rendered dnd5e character sheet.
 * @param {object} _app - The character sheet application
 * @param {HTMLElement} element - The sheet root element
 * @param {object} data - The sheet data
 */
export function onActorSheetRender(_app, element, data) {
  const actor = data.actor;
  if (!PartyMode.isSpellcaster(actor)) return;
  if (!element.querySelector('section.tab[data-tab="spells"]')) return;
  tryAddButton({
    element,
    anchor: 'section.tab[data-tab="spells"] item-list-controls search ul.controls li:has(button[data-action="filter"])',
    dedupeSelector: '.spell-book-button',
    factory: () => {
      const li = document.createElement('li');
      li.appendChild(createSpellBookButton(actor, { className: 'unbutton filter-control always-interactive spell-book-button' }));
      return li;
    }
  });
}

/**
 * Add the Party Spells button to a rendered dnd5e group actor sheet.
 * @param {object} _sheet - The group actor sheet
 * @param {HTMLElement} element - The sheet root element
 * @param {object} data - The sheet data
 */
export function onGroupActorRender(_sheet, element, data) {
  const actor = data.actor;
  if (actor?.type !== 'group') return;
  const spellcasters = (actor.system?.creatures || []).filter((a) => PartyMode.isSpellcaster(a));
  if (!spellcasters.length) return;
  tryAddButton({
    element,
    anchor: '.sheet-header-buttons .long-rest.gold-button',
    dedupeSelector: '.party-coordinator-button',
    factory: () => createPartyButton({ groupActor: actor, partyActors: spellcasters, className: 'party-coordinator-button gold-button' })
  });
}

/**
 * Add a Spell List Manager button to the journal sidebar footer (GM only).
 * @param {object} app - The journal sidebar application
 */
export function onCompendiumDirectoryRender(app) {
  if (!game.user.isGM) return;
  const footer = app.element?.querySelector('.directory-footer');
  if (!footer) return;
  if (footer.querySelector('.spell-book-buttons-container')) return;
  const container = document.createElement('div');
  container.classList.add('spell-book-buttons-container');
  const button = document.createElement('button');
  button.type = 'button';
  button.classList.add('spell-book-journal-button');
  button.innerHTML = `<i class="fas fa-bars-progress"></i> ${_loc('SPELLBOOK.UI.JournalButton')}`;
  button.addEventListener('click', () => new SpellListManager().render({ force: true }));
  container.appendChild(button);
  footer.appendChild(container);
}

/**
 * Credit every class's swap allowance after a rest.
 * @param {object} actor - The resting actor
 * @param {object} result - The rest result
 * @returns {Promise<void>}
 */
export async function onRestCompleted(actor, result) {
  const trigger = result.longRest ? SWAP_MODES.LONG_REST : SWAP_MODES.SHORT_REST;
  const restId = foundry.utils.randomID();
  const lines = [];
  const assistClasses = [];
  let swaps = 0;
  for (const [classId, classData] of Object.entries(actor.spellcastingClasses ?? {})) {
    const allowance = await SpellManager.creditAllowance(actor, classId, trigger, { restId });
    if (!allowance) continue;
    const parts = [SpellManager.describeBudget(SpellManager.budgetOf(allowance.spell), 'Spells'), SpellManager.describeBudget(SpellManager.budgetOf(allowance.cantrip), 'Cantrips')].filter(Boolean);
    if (parts.length) lines.push({ name: classData.name, line: _loc('SPELLBOOK.LongRest.SwapLine', { className: classData.name, budget: parts.join(', ') }) });
    const classSwaps = LevelUpAssist.restSwaps(actor, classId);
    if (classSwaps > 0) assistClasses.push(classId);
    swaps += classSwaps;
  }
  if (!lines.length || !actor.isOwner) return;
  const player = game.user.isGM && game.users.find((user) => user.active && !user.isGM && actor.testUserPermission(user, 'OWNER'));
  const prompt = { longRest: result.longRest, lines, assistClasses, swaps };
  if (player) player.query(QUERIES.REST_SWAP_PROMPT, { actorUuid: actor.uuid, ...prompt });
  else await promptRestSwap(actor, prompt);
}

/**
 * Show a rest swap prompt the GM sent to this player.
 * @param {object} data - The actor UUID plus promptRestSwap's prompt data
 * @param {string} data.actorUuid - The resting actor's UUID
 * @returns {Promise<boolean>} True once the prompt is shown
 */
export async function onRestSwapQuery({ actorUuid, ...prompt }) {
  const actor = await fromUuid(actorUuid);
  if (actor) promptRestSwap(actor, prompt);
  return true;
}
