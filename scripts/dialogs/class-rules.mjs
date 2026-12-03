import { CARRYOVER_MODES, ENFORCEMENT_MODES, FLAGS, LIST_KINDS, MODULE, RITUAL_CASTING_MODES, RULE_SETS, SETTINGS, SWAP_MODES, TEMPLATES, WIZARD_DEFAULTS } from '../constants.mjs';
import { getSpellListName, getSpellListPages, isSourceHiddenSpellList, syncGrantedSpellList } from '../data/_module.mjs';
import { getPackTopLevelFolderName } from '../data/compendium-packs.mjs';
import { ClassManager, RuleSet, SpellManager } from '../managers/_module.mjs';
import { invalidateActorCaches } from '../utils/invalidation.mjs';
import { buildDisplayGroups, saveDisplaySettings, wireSelectAll } from './details-customization.mjs';

const { ApplicationV2, DialogV2, HandlebarsApplicationMixin } = foundry.applications.api;

/** @type {object[]} Swap timing options */
const SWAP_OPTIONS = [
  { value: SWAP_MODES.NONE, label: 'SPELLBOOK.Settings.SpellSwapping.None' },
  { value: SWAP_MODES.LEVEL_UP, label: 'SPELLBOOK.Settings.SpellSwapping.LevelUp' },
  { value: SWAP_MODES.ASI, label: 'SPELLBOOK.Settings.SpellSwapping.ASI' },
  { value: SWAP_MODES.LONG_REST, label: 'SPELLBOOK.Settings.SpellSwapping.LongRest' },
  { value: SWAP_MODES.SHORT_REST, label: 'SPELLBOOK.Settings.SpellSwapping.ShortRest' }
];

/** @type {object[]} Character page sections */
const CHARACTER_SECTIONS = [
  { id: 'rules', icon: 'fas fa-gavel', label: 'SPELLBOOK.Settings.ClassRules.Section.Rules' },
  { id: 'display', icon: 'fas fa-eye', label: 'SPELLBOOK.Settings.ClassRules.Section.Display' }
];

/** @type {object[]} Class page sections */
const CLASS_SECTIONS = [
  { id: 'lists', icon: 'fas fa-list', label: 'SPELLBOOK.Settings.ClassRules.Section.Lists' },
  { id: 'prep', icon: 'fas fa-square-check', label: 'SPELLBOOK.Settings.ClassRules.Section.Preparation' },
  { id: 'swap', icon: 'fas fa-right-left', label: 'SPELLBOOK.Settings.ClassRules.Section.Swapping' },
  { id: 'book', icon: 'fas fa-book', label: 'SPELLBOOK.Settings.ClassRules.Section.Spellbook' }
];

/**
 * Options for a per-actor override select.
 * @param {string[]} values - The choices
 * @param {Function} label - Maps a value to its label
 * @returns {object[]} Select options
 */
function overrideOptions(values, label) {
  return values.map((value) => ({ value, label: label(value) }));
}

/** @type {string[][]} Form field, actor flag and world setting for each per-actor override */
const OVERRIDES = [
  ['enforcementOverride', FLAGS.PREPARATION_ENFORCEMENT, SETTINGS.PREPARATION_ENFORCEMENT],
  ['notifyGm', FLAGS.NOTIFY_GM, SETTINGS.NOTIFY_GM_ON_SPELL_CHANGES],
  ['carryoverOverride', FLAGS.SWAP_CARRYOVER, SETTINGS.SWAP_CARRYOVER]
];

/**
 * Label for a setting choice from its lang key prefix.
 * @param {string} prefix - Lang key prefix
 * @returns {Function} Maps a value to its label
 */
function modeLabel(prefix) {
  return (mode) => _loc(`${prefix}.${mode.charAt(0).toUpperCase()}${mode.slice(1)}`);
}

/**
 * Group spell list options by their group label.
 * @param {object[]} options - Options with value, label and group
 * @param {string[]} selected - Selected list UUIDs
 * @returns {object[]} Groups of `{label, options}`
 */
function groupListOptions(options, selected) {
  const groups = new Map();
  for (const opt of options) {
    if (!groups.has(opt.group)) groups.set(opt.group, []);
    groups.get(opt.group).push({ ...opt, selected: selected.includes(opt.value) });
  }
  const order = ['Class', 'Subclass', 'Other'].map((g) => _loc(`SPELLBOOK.Settings.SpellListGroups.${g}`));
  return [...groups].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b)).map(([label, options]) => ({ label, options }));
}

/**
 * The plural-aware total line under a preparation bonus.
 * @param {string} key - Lang key prefix with .one and .other
 * @param {number} count - The total
 * @returns {string} The localized line
 */
function totalLine(key, count) {
  return _loc(`${key}.${game.i18n.pluralRules.select(count)}`, { count });
}

/** @type {object[]} Ritual casting behavior options */
const RITUAL_OPTIONS = [
  { value: RITUAL_CASTING_MODES.NONE, label: 'SPELLBOOK.Settings.RitualCasting.None' },
  { value: RITUAL_CASTING_MODES.PREPARED, label: 'SPELLBOOK.Settings.RitualCasting.Prepared' },
  { value: RITUAL_CASTING_MODES.ALWAYS, label: 'SPELLBOOK.Settings.RitualCasting.Always' }
];

/**
 * Load available spell list options for the custom spell list multi-select.
 * @param {object} actor - The actor whose rules are being edited
 * @param {Set<string>} [assignedUuids] - UUIDs already assigned to a class; kept in the list even if source-hidden so a save can't drop them
 * @returns {Promise<object[]>} Array of { value, label, group } option objects
 */
async function loadSpellListOptions(actor, assignedUuids = new Set()) {
  const hiddenLists = game.settings.get(MODULE.ID, SETTINGS.HIDDEN_SPELL_LISTS) || [];
  const allPacks = Array.from(game.packs).filter((p) => p.metadata.type === 'JournalEntry');
  const options = [];
  const pagesByPack = await Promise.all(allPacks.map((pack) => getSpellListPages(pack)));
  for (const [i, pack] of allPacks.entries()) {
    try {
      const folderName = getPackTopLevelFolderName(pack) ?? pack.metadata.label;
      const pages = pagesByPack[i];
      for (const page of pages) {
        if (hiddenLists.includes(page.uuid)) continue;
        const flags = page.flags?.[MODULE.ID] || {};
        const isGranted = flags.kind === LIST_KINDS.GRANTED;
        if (isGranted && flags.actorId !== actor.id && !assignedUuids.has(page.uuid)) continue;
        const isActorOwned = !!flags.actorId;
        const isModuleList = flags.kind === LIST_KINDS.CUSTOM || flags.kind === LIST_KINDS.MERGED;
        const exempt = isActorOwned || isModuleList;
        const sourceHidden = isSourceHiddenSpellList(page.system?.spells, exempt);
        if (sourceHidden && !assignedUuids.has(page.uuid)) continue;
        const name = getSpellListName(page);
        let label = name;
        if (isActorOwned && !isGranted) {
          const owner = game.actors.get(flags.actorId);
          label = `${name} (${owner?.name ?? _loc('ATLAS.Common.Character')})`;
        } else if (!isActorOwned && !isModuleList) {
          label = `${name} (${folderName})`;
        }
        if (sourceHidden) label = `${label} (${_loc('SPELLBOOK.Settings.SourceDisabledSuffix')})`;
        const type = page.system?.type || 'other';
        const groupKey =
          type === 'class' ? 'SPELLBOOK.Settings.SpellListGroups.Class' : type === 'subclass' ? 'SPELLBOOK.Settings.SpellListGroups.Subclass' : 'SPELLBOOK.Settings.SpellListGroups.Other';
        options.push({ value: page.uuid, label, group: _loc(groupKey) });
      }
    } catch (error) {
      ATLAS.log(2, `Skipping pack "${pack?.metadata?.label ?? pack?.metadata?.id}" while building spell list options`, error);
    }
  }
  options.sort((a, b) => a.label.localeCompare(b.label));
  return options;
}

/**
 * Build per-class context data for the template.
 * @param {object} actor - The actor document
 * @param {object[]} spellListOptions - Available spell list options
 * @param {object} tabGroups - The app's active tabs
 * @returns {Promise<object[]>} Array of class context objects
 */
async function buildClassContexts(actor, spellListOptions, tabGroups) {
  const classes = ClassManager.detectSpellcastingClasses(actor);
  const wizards = ClassManager.getWizardEnabledClasses(actor);
  const policies = Object.fromEntries(await Promise.all(Object.keys(classes).map(async (id) => [id, await RuleSet.getPolicy(actor, id)])));
  return Object.entries(classes)
    .map(([identifier, data]) => {
      const rules = RuleSet.getClassRules(actor, identifier);
      const wizard = wizards.find((w) => w.identifier === identifier);
      const extra = rules.extraSpellSwap ?? {};
      const school = rules.schoolRestriction ?? {};
      const currentCantrips = SpellManager.getCurrentCantripCount(actor, identifier);
      const maxCantrips = SpellManager.getMaxCantrips(actor, identifier);
      const noScaleValue = maxCantrips === 0 && rules.showCantrips;
      const customList = rules.customSpellList || [];
      const customSubclassList = rules.customSubclassSpellList || [];
      const group = `class-${identifier}`;
      const section = tabGroups[group] ?? 'lists';
      const policy = policies[identifier];
      return {
        identifier,
        name: data.name,
        img: data.img,
        group,
        section,
        sections: CLASS_SECTIONS.map((s) => ({ ...s, active: s.id === section })),
        active: tabGroups.primary === identifier,
        usesSpellbook: !!wizard,
        isNaturalWizard: !!wizard?.isNaturalWizard,
        spellTotal: totalLine('SPELLBOOK.Settings.ClassRules.SpellTotal', policy?.capSpells ?? 0),
        cantripTotal: totalLine('SPELLBOOK.Settings.ClassRules.CantripTotal', policy?.capCantrips ?? 0),
        noScaleValue,
        stats: { currentCantrips, maxCantrips },
        rules: {
          showCantrips: rules.showCantrips !== false,
          forceWizardMode: rules.forceWizardMode === true,
          cantripSwapping: rules.cantripSwapping,
          spellSwapping: rules.spellSwapping,
          ritualCasting: rules.ritualCasting,
          spellPreparationBonus: rules.spellPreparationBonus,
          cantripPreparationBonus: rules.cantripPreparationBonus,
          spellLearningCostMultiplier: rules.spellLearningCostMultiplier,
          spellLearningTimeMultiplier: rules.spellLearningTimeMultiplier,
          startingSpells: rules.startingSpells ?? WIZARD_DEFAULTS.STARTING_SPELLS,
          spellsPerLevel: rules.spellsPerLevel ?? WIZARD_DEFAULTS.SPELLS_PER_LEVEL,
          spellSwapCount: rules.spellSwapCount,
          cantripSwapCount: rules.cantripSwapCount,
          extraMode: extra.mode || SWAP_MODES.NONE,
          extraCount: extra.count ?? 1,
          extraMinLevel: extra.minLevel ?? 0,
          offSchoolAt: (school.offSchoolAt ?? []).join(', ')
        },
        schoolOptions: Object.entries(CONFIG.DND5E.spellSchools).map(([value, cfg]) => ({ value, label: cfg.label, selected: !school.schools?.length || school.schools.includes(value) })),
        spellListGroups: groupListOptions(spellListOptions, customList),
        subclassListGroups: groupListOptions(spellListOptions, customSubclassList)
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Per-class spellcasting rule configuration dialog. */
export class ClassRules extends HandlebarsApplicationMixin(ApplicationV2) {
  /** @override */
  static DEFAULT_OPTIONS = {
    id: 'spellbook-class-rules',
    classes: ['spell-book', 'class-rules'],
    tag: 'form',
    position: { width: 640, height: 550 },
    window: { icon: 'fas fa-cog', resizable: true, controls: [{ icon: 'fas fa-rotate-left', label: 'SPELLBOOK.Settings.ClassRules.Reset.Label', action: 'resetClass' }] },
    form: { handler: ClassRules.#onSubmit, closeOnSubmit: true },
    actions: { resetClass: ClassRules.#onResetClass }
  };

  /** @override */
  static PARTS = { form: { template: TEMPLATES.DIALOGS.CLASS_RULES, scrollable: ['.section-panes'] } };

  /**
   * @param {object} [options] - Application options
   * @param {object} options.actor - The actor to configure
   * @param {Function} [options.onSave] - Callback invoked after a successful save submit.
   * @param {Function} [options.onCancel] - Callback invoked when the dialog closes without saving.
   */
  constructor({ actor, onSave, onCancel, ...options } = {}) {
    super(options);
    this.actor = actor;
    this._onSave = onSave;
    this._onCancel = onCancel;
    this._saved = false;
  }

  /** @override */
  async _preClose(options) {
    await super._preClose?.(options);
    if (!this._saved) await this._onCancel?.();
  }

  /** @override */
  get title() {
    return _loc('SPELLBOOK.Settings.ClassRules.Title', { name: this.actor.name });
  }

  /** @override */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    await RuleSet.initializeNewClasses(this.actor);
    const assignedUuids = new Set();
    for (const classId of Object.keys(ClassManager.detectSpellcastingClasses(this.actor))) {
      const rules = RuleSet.getClassRules(this.actor, classId);
      for (const key of ['customSpellList', 'customSubclassSpellList']) for (const uuid of rules[key] || []) if (uuid) assignedUuids.add(uuid);
    }
    const spellListOptions = await loadSpellListOptions(this.actor, assignedUuids);
    const classIds = Object.keys(ClassManager.detectSpellcastingClasses(this.actor));
    if (this.scrollToClass && classIds.includes(this.scrollToClass)) Object.assign(this.tabGroups, { primary: this.scrollToClass, [`class-${this.scrollToClass}`]: 'lists' });
    if (!this.tabGroups.primary || (this.tabGroups.primary !== 'character' && !classIds.includes(this.tabGroups.primary))) this.tabGroups.primary = classIds[0] ?? 'character';
    this.tabGroups.character ??= 'rules';
    context.classes = await buildClassContexts(this.actor, spellListOptions, this.tabGroups);
    context.primaryTabs = [
      { id: 'character', icon: 'fas fa-user', label: _loc('ATLAS.Common.Character'), active: this.tabGroups.primary === 'character' },
      ...context.classes.map((c) => ({ id: c.identifier, img: c.img, label: c.name, active: c.active }))
    ];
    context.iconTabs = context.classes.length > 3;
    context.characterActive = this.tabGroups.primary === 'character';
    context.characterSection = this.tabGroups.character;
    context.characterSections = CHARACTER_SECTIONS.map((s) => ({ ...s, active: s.id === this.tabGroups.character }));
    context.displayGroups = buildDisplayGroups()
      .filter((g) => g.scope === 'SpellBook')
      .map((g) => ({ ...g, label: _loc(`SPELLBOOK.Settings.DetailsCustomization.${g.kind}`) }));
    context.swapOptions = SWAP_OPTIONS;
    context.ritualOptions = RITUAL_OPTIONS;
    const flag = (key) => this.actor.getFlag(MODULE.ID, key);
    const setting = (key) => game.settings.get(MODULE.ID, key);
    context.enforcementOptions = overrideOptions(Object.values(ENFORCEMENT_MODES), modeLabel('SPELLBOOK.Settings.PreparationEnforcement'));
    context.enforcementValue = flag(FLAGS.PREPARATION_ENFORCEMENT) ?? setting(SETTINGS.PREPARATION_ENFORCEMENT);
    context.broadcastOptions = overrideOptions(['true', 'false'], (value) => _loc(value === 'true' ? 'ATLAS.Common.On' : 'ATLAS.Common.Off'));
    context.broadcastValue = String(flag(FLAGS.NOTIFY_GM) ?? setting(SETTINGS.NOTIFY_GM_ON_SPELL_CHANGES));
    context.carryoverOptions = overrideOptions(Object.values(CARRYOVER_MODES), modeLabel('SPELLBOOK.Settings.SwapCarryover'));
    context.carryoverValue = flag(FLAGS.SWAP_CARRYOVER) ?? setting(SETTINGS.SWAP_CARRYOVER);
    return context;
  }

  /** @override */
  _onFirstRender(context, options) {
    super._onFirstRender(context, options);
    this.element.addEventListener('change', (event) => {
      if (event.target.dataset.toggles) this.#syncVisibility();
    });
  }

  /** Show or hide rows that depend on another field in the same class page. */
  #syncVisibility() {
    for (const page of this.element.querySelectorAll('.rules-page[data-class]')) {
      const on = {
        cantrips: page.querySelector('[data-toggles="cantrips"]')?.checked !== false,
        extra: page.querySelector('[data-toggles="extra"]')?.value !== SWAP_MODES.NONE,
        spellSwap: page.querySelector('[data-toggles="spellSwap"]')?.value !== SWAP_MODES.NONE,
        cantripSwap: page.querySelector('[data-toggles="cantripSwap"]')?.value !== SWAP_MODES.NONE,
        book: page.querySelector('[data-toggles="book"]')?.checked === true
      };
      for (const row of page.querySelectorAll('[data-shown-by]')) row.hidden = !row.dataset.shownBy.split(' ').every((key) => on[key]);
    }
  }

  /** @override */
  _onRender(context, options) {
    super._onRender(context, options);
    this.#syncVisibility();
    wireSelectAll(this.element);
    if (!this.scrollToClass) return;
    this.element.querySelector(`.rules-page[data-class="${this.scrollToClass}"] .spell-list-group`)?.classList.add('rules-highlight');
    this.scrollToClass = null;
  }

  /**
   * Ask which class and rule set to reset, then fill the form with those defaults. Nothing saves until Save.
   * @this {ClassRules}
   */
  static async #onResetClass() {
    const classIds = [...this.element.querySelectorAll('.rules-page[data-class]')].map((page) => page.dataset.class);
    if (!classIds.length) return;
    const name = (id) => this.actor.classes?.[id]?.name ?? id;
    const current = classIds.includes(this.tabGroups.primary) ? this.tabGroups.primary : classIds[0];
    const label = modeLabel('SPELLBOOK.Settings.SpellcastingRuleSet');
    const world = game.settings.get(MODULE.ID, SETTINGS.SPELLCASTING_RULE_SET);
    let content = `<p>${_loc('SPELLBOOK.Settings.ClassRules.Reset.Content')}</p>`;
    if (classIds.length > 1) {
      const options = [{ value: '', label: _loc('SPELLBOOK.Settings.ClassRules.Reset.All') }, ...classIds.map((id) => ({ value: id, label: name(id) }))];
      const select = foundry.applications.fields.createSelectInput({ name: 'classId', options, value: current });
      content += foundry.applications.fields.createFormGroup({ label: _loc('SPELLBOOK.Settings.ClassRules.Reset.Class'), input: select }).outerHTML;
    }
    const result = await DialogV2.wait({
      window: { title: 'SPELLBOOK.Settings.ClassRules.Reset.Label', icon: 'fas fa-rotate-left' },
      content,
      buttons: [RULE_SETS.LEGACY, RULE_SETS.MODERN].map((mode) => ({
        action: mode,
        label: label(mode),
        default: mode === world,
        callback: (_e, button) => ({ ruleSet: mode, classId: button.form.elements.classId?.value ?? current })
      })),
      rejectClose: false
    });
    if (!result) return;
    for (const classId of result.classId ? [result.classId] : classIds) this.#fillDefaults(classId, result.ruleSet);
    this.#syncVisibility();
    ui.notifications.info('SPELLBOOK.Settings.ClassRules.Reset.Done', { localize: true });
  }

  /**
   * Fill one class page with a rule set's defaults. Spell lists are kept.
   * @param {string} classId - The class identifier
   * @param {string} ruleSet - 'legacy' or 'modern'
   */
  #fillDefaults(classId, ruleSet) {
    const page = this.element.querySelector(`.rules-page[data-class="${classId}"]`);
    const d = RuleSet.getClassDefaults(this.actor, classId, ruleSet);
    const values = {
      spellSwapping: d.spellSwapping,
      spellSwapCount: d.spellSwapCount,
      cantripSwapping: d.cantripSwapping,
      cantripSwapCount: d.cantripSwapCount,
      'extraSpellSwap.mode': d.extraSpellSwap?.mode ?? SWAP_MODES.NONE,
      'extraSpellSwap.count': d.extraSpellSwap?.count ?? 1,
      'extraSpellSwap.minLevel': d.extraSpellSwap?.minLevel ?? 0,
      'schoolRestriction.schools': d.schoolRestriction?.schools ?? Object.keys(CONFIG.DND5E.spellSchools),
      'schoolRestriction.offSchoolAt': (d.schoolRestriction?.offSchoolAt ?? []).join(', '),
      ritualCasting: d.ritualCasting,
      showCantrips: d.showCantrips,
      spellPreparationBonus: d.spellPreparationBonus,
      cantripPreparationBonus: d.cantripPreparationBonus,
      forceWizardMode: d.forceWizardMode,
      spellLearningCostMultiplier: d.spellLearningCostMultiplier,
      spellLearningTimeMultiplier: d.spellLearningTimeMultiplier,
      startingSpells: WIZARD_DEFAULTS.STARTING_SPELLS,
      spellsPerLevel: WIZARD_DEFAULTS.SPELLS_PER_LEVEL
    };
    for (const [field, value] of Object.entries(values)) {
      const input = page.querySelector(`[name="class.${classId}.${field}"]`);
      if (!input || input.disabled) continue;
      if (input.type === 'checkbox') input.checked = !!value;
      else input.value = value;
    }
  }

  /**
   * Save per-class rules from form data.
   * @param {SubmitEvent} _event - Form submission event
   * @param {HTMLFormElement} _form - The form element
   * @param {object} formData - Processed form data
   */
  static async #onSubmit(_event, _form, formData) {
    const { actor } = this;
    await saveDisplaySettings(formData.object);
    const data = foundry.utils.expandObject(formData.object);
    // Build all flag updates into a single actor update
    const flagUpdates = {};

    // ponytail: a choice matching the world setting clears the override, so the actor follows later world changes
    for (const [field, flag, setting] of OVERRIDES) {
      if (data[field] === undefined) continue;
      const world = game.settings.get(MODULE.ID, setting);
      const value = typeof world === 'boolean' ? data[field] === 'true' : data[field];
      if (value === world) flagUpdates[`flags.${MODULE.ID}.-=${flag}`] = null;
      else flagUpdates[`flags.${MODULE.ID}.${flag}`] = value;
    }
    // Per-class rules
    if (data.class) {
      const classRules = actor.getFlag(MODULE.ID, FLAGS.CLASS_RULES) || {};
      const firstAssigned = [];
      for (const [classId, raw] of Object.entries(data.class)) {
        const previous = classRules[classId] || {};
        const rules = {};
        rules.showCantrips = raw.showCantrips === true || raw.showCantrips === 'true';
        rules.forceWizardMode = raw.forceWizardMode === true || raw.forceWizardMode === 'true';
        rules.cantripSwapping = raw.cantripSwapping || SWAP_MODES.NONE;
        rules.spellSwapping = raw.spellSwapping || SWAP_MODES.NONE;
        rules.ritualCasting = raw.ritualCasting || RITUAL_CASTING_MODES.NONE;
        rules.spellPreparationBonus = parseInt(raw.spellPreparationBonus) || 0;
        rules.cantripPreparationBonus = parseInt(raw.cantripPreparationBonus) || 0;
        rules.spellSwapCount = Math.max(0, parseInt(raw.spellSwapCount) || 0);
        rules.cantripSwapCount = Math.max(0, parseInt(raw.cantripSwapCount) || 0);
        const extraMode = raw.extraSpellSwap?.mode || SWAP_MODES.NONE;
        rules.extraSpellSwap =
          extraMode === SWAP_MODES.NONE ? null : { mode: extraMode, count: Math.max(0, parseInt(raw.extraSpellSwap.count) || 0), minLevel: Math.max(0, parseInt(raw.extraSpellSwap.minLevel) || 0) };
        const schools = [raw.schoolRestriction?.schools ?? []].flat().filter(Boolean);
        const offSchoolAt = String(raw.schoolRestriction?.offSchoolAt ?? '')
          .split(/[\s,]+/)
          .map((n) => parseInt(n))
          .filter((n) => n > 0);
        // ponytail: all or none ticked both mean unrestricted
        rules.schoolRestriction = schools.length && schools.length < Object.keys(CONFIG.DND5E.spellSchools).length ? { schools, offSchoolAt } : null;
        if (raw.spellLearningCostMultiplier !== undefined) rules.spellLearningCostMultiplier = parseInt(raw.spellLearningCostMultiplier) || WIZARD_DEFAULTS.SPELL_LEARNING_COST_MULTIPLIER;
        if (raw.spellLearningTimeMultiplier !== undefined) rules.spellLearningTimeMultiplier = parseFloat(raw.spellLearningTimeMultiplier) || WIZARD_DEFAULTS.SPELL_LEARNING_TIME_MULTIPLIER;
        if (raw.startingSpells !== undefined) rules.startingSpells = parseInt(raw.startingSpells) || WIZARD_DEFAULTS.STARTING_SPELLS;
        if (raw.spellsPerLevel !== undefined) rules.spellsPerLevel = parseInt(raw.spellsPerLevel) || WIZARD_DEFAULTS.SPELLS_PER_LEVEL;
        if (raw.customSpellList !== undefined) {
          rules.customSpellList = raw.customSpellList.filter((v) => v?.trim());
          if (!previous.customSpellList?.length && rules.customSpellList.length) firstAssigned.push(classId);
        }
        if (raw.customSubclassSpellList !== undefined) rules.customSubclassSpellList = raw.customSubclassSpellList.filter((v) => v?.trim());
        const wasShowing = previous.showCantrips !== false;
        if (wasShowing && !rules.showCantrips) await ClassRules.#removeCantripsForClass(actor, classId);
        classRules[classId] = { ...classRules[classId], ...rules };
      }
      const grantedList = await syncGrantedSpellList(actor, { create: firstAssigned.length > 0 });
      if (grantedList) {
        for (const classId of firstAssigned) {
          const lists = classRules[classId].customSpellList;
          if (!lists.includes(grantedList.uuid)) lists.push(grantedList.uuid);
        }
      }
      flagUpdates[`flags.${MODULE.ID}.${FLAGS.CLASS_RULES}`] = classRules;
    }
    await actor.update(flagUpdates);
    invalidateActorCaches(actor);
    this._saved = true;
    await this._onSave?.();
    ATLAS.log(3, `Class rules saved for ${actor.name}`);
  }

  /**
   * Remove non-granted, non-always-prepared cantrips for a class.
   * @param {object} actor - The actor
   * @param {string} classId - The class identifier
   */
  static async #removeCantripsForClass(actor, classId) {
    const idsToRemove = actor.items
      .filter((i) => i.type === 'spell' && i.system.level === 0 && ClassManager.getSpellClassIdentifier(i) === classId && i.system.prepared !== 2 && !i.flags?.dnd5e?.cachedFor)
      .map((i) => i.id);
    if (idsToRemove.length > 0) await actor.deleteEmbeddedDocuments('Item', idsToRemove);
  }

  /**
   * Open the dialog for the given actor.
   * @param {object} actor - The actor to configure
   * @returns {ClassRules} The dialog instance
   */
  static open(actor) {
    const existing = foundry.applications.instances.get('spellbook-class-rules');
    if (existing) {
      existing.actor = actor;
      existing.render({ force: true });
      return existing;
    }
    const dialog = new ClassRules({ actor });
    dialog.render({ force: true });
    return dialog;
  }
}
