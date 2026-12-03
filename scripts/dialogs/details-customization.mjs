import { MODULE, TEMPLATES, UI_ELEMENTS } from '../constants.mjs';

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/** @type {object[]} Player spell book UI toggles */
const PLAYER_UI = UI_ELEMENTS.filter((element) => !element.metadata);

/** @type {object[]} Player spell metadata toggles */
const PLAYER_METADATA = UI_ELEMENTS.filter((element) => element.metadata);

/** @type {object[]} GM spell list manager UI toggles */
const GM_UI = PLAYER_UI.filter((element) => element.gm);

/** @type {object[]} GM spell metadata toggles */
const GM_METADATA = PLAYER_METADATA.filter((element) => element.gm);

/**
 * Build render context for the setting-item.hbs partial.
 * @param {object[]} group - Element definitions for a single group
 * @param {string} prefix - DOM id prefix for generated checkboxes
 * @param {'player'|'gm'} audience - Which of the element's two settings the group edits
 * @returns {object[]} Array of partial-compatible items
 */
function buildItems(group, prefix, audience) {
  return group.map((element) => {
    const setting = element[audience];
    return { key: element.key, id: `${prefix}-${element.key}`, name: setting, checked: game.settings.get(MODULE.ID, setting), label: element.label, description: element.description };
  });
}

/**
 * Display toggle groups the current user can edit.
 * @returns {object[]} Groups of `{section, scope, kind, items}`
 */
export function buildDisplayGroups() {
  const groups = [
    { section: 'player-ui', scope: 'SpellBook', kind: 'UIElements', items: buildItems(PLAYER_UI, 'player-ui', 'player') },
    { section: 'player-metadata', scope: 'SpellBook', kind: 'MetadataElements', items: buildItems(PLAYER_METADATA, 'player-metadata', 'player') }
  ];
  if (game.user.isGM) {
    groups.push(
      { section: 'gm-ui', scope: 'SpellListManager', kind: 'UIElements', items: buildItems(GM_UI, 'gm-ui', 'gm') },
      { section: 'gm-metadata', scope: 'SpellListManager', kind: 'MetadataElements', items: buildItems(GM_METADATA, 'gm-metadata', 'gm') }
    );
  }
  return groups.map((g) => ({
    ...g,
    label: _loc('SPELLBOOK.Settings.DetailsCustomization.GroupLegend', {
      scope: _loc(`SPELLBOOK.Settings.DetailsCustomization.${g.scope}`),
      section: _loc(`SPELLBOOK.Settings.DetailsCustomization.${g.kind}`)
    })
  }));
}

/**
 * Wire each `[data-section]` group's select-all checkbox to its members.
 * @param {HTMLElement} root - Element holding the groups
 */
export function wireSelectAll(root) {
  for (const group of root.querySelectorAll('[data-section]')) {
    const selectAll = group.querySelector('input.select-all');
    const members = group.querySelectorAll('input[type="checkbox"][name]');
    if (!selectAll || !members.length) continue;
    const sync = () => {
      const checked = Array.from(members).filter((m) => m.checked).length;
      selectAll.checked = checked === members.length;
      selectAll.indeterminate = checked > 0 && checked < members.length;
    };
    selectAll.addEventListener('change', () => members.forEach((m) => (m.checked = selectAll.checked)));
    members.forEach((m) => m.addEventListener('change', sync));
    sync();
  }
}

/**
 * Save display toggles found in form data and refresh open consumers.
 * @param {object} data - Flat form data keyed by setting name
 */
export async function saveDisplaySettings(data) {
  const settingKeys = UI_ELEMENTS.flatMap((element) => (game.user.isGM && element.gm ? [element.player, element.gm] : [element.player]));
  const changed = settingKeys.filter((key) => key in data && game.settings.get(MODULE.ID, key) !== (data[key] === true || data[key] === 'true'));
  if (!changed.length) return;
  await Promise.all(changed.map((key) => game.settings.set(MODULE.ID, key, data[key] === true || data[key] === 'true')));
  for (const id of ['player-spell-book', `spell-list-manager-${MODULE.ID}`]) foundry.applications.instances.get(id)?.refreshDisplay?.();
}

/** Spell detail display configuration dialog. */
export class DetailsCustomization extends HandlebarsApplicationMixin(ApplicationV2) {
  /** @override */
  static DEFAULT_OPTIONS = {
    id: 'spellbook-details-customization',
    classes: ['spell-book', 'details-customization'],
    tag: 'form',
    position: { width: 560, height: 700 },
    window: { icon: 'fas fa-palette', resizable: true, contentClasses: ['standard-form'] },
    form: { handler: DetailsCustomization.#onSubmit, closeOnSubmit: true }
  };

  /** @override */
  static PARTS = { form: { template: TEMPLATES.DIALOGS.DETAILS_CUSTOMIZATION, scrollable: ['.scroll-body'] } };

  /** @override */
  get title() {
    return _loc('SPELLBOOK.Settings.DetailsCustomization.Title');
  }

  /** @override */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    context.groups = buildDisplayGroups();
    return context;
  }

  /** @override */
  _onRender(context, options) {
    super._onRender(context, options);
    wireSelectAll(this.element);
  }

  /**
   * Persist all toggles and refresh open consumers.
   * @param {SubmitEvent} _event - Form submission event
   * @param {HTMLFormElement} _form - The form element
   * @param {object} formData - Processed form data
   */
  static async #onSubmit(_event, _form, formData) {
    await saveDisplaySettings(formData.object);
    ATLAS.log(3, 'Details customization saved');
  }
}
