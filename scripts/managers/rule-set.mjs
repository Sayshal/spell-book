import { CLASS_IDENTIFIERS, CLASS_RULE_NAMES, FLAGS, MODULE, RITUAL_CASTING_MODES, RULE_SETS, SETTINGS, SPELL_MODE, SWAP_MODES, TEMPLATES, WIZARD_DEFAULTS } from '../constants.mjs';
import { parseClassSpellKey } from '../data/class-spell-key.mjs';
import { getClassSpellList } from '../data/spell-list-resolver.mjs';
import { syncGrantedSpellList } from '../data/custom-lists.mjs';
import { getDefaultClassLists } from '../data/spell-list-registry.mjs';
import { ClassManager } from './class-manager.mjs';
import { SpellDataManager } from './spell-data-manager.mjs';
import { SpellManager } from './spell-manager.mjs';
import { WizardBook } from './wizard-book.mjs';

/** @type {string[]} Class rule keys that hold spell list UUIDs */
const LIST_RULE_KEYS = ['customSpellList', 'customSubclassSpellList'];

/** @type {Object<string, {schools: string[], offSchoolAt: number[]}>} 2014 subclass casters limited to two schools */
const SUBCLASS_SCHOOL_RULES = {
  'eldritch-knight': { schools: ['abj', 'evo'], offSchoolAt: [3, 8, 14, 20] },
  'arcane-trickster': { schools: ['enc', 'ill'], offSchoolAt: [3, 8, 14, 20] }
};

/** @type {Object<string, string[]>} Spell identifiers a subclass can never drop */
const SUBCLASS_FIXED_SPELLS = { 'arcane-trickster': ['mage-hand'] };

const { renderTemplate } = foundry.applications.handlebars;

/** Rule Set Manager - Centralized spellcasting rule configuration and management. */
export class RuleSet {
  /**
   * Cache for class rules by actor. Uses WeakMap for automatic cleanup when actors are deleted.
   * @type {WeakMap<object, Map<string, object>>}
   * @private
   */
  static #classRules = new WeakMap();

  /**
   * Resolved spell list membership per actor and class.
   * @type {WeakMap<object, Map<string, {listUuids: Set<string>, bookUuids: Set<string>|null}>>}
   * @private
   */
  static #policyLists = new WeakMap();

  /**
   * Drop cached class rules for one actor.
   * @param {object} actor - The actor document
   * @returns {void}
   */
  static invalidateCache(actor) {
    this.#classRules.delete(actor);
    this.#policyLists.delete(actor);
  }

  /**
   * Drop cached policy list membership for an actor.
   * @param {object} actor - The actor document
   * @returns {void}
   */
  static invalidatePolicyLists(actor) {
    this.#policyLists.delete(actor);
  }

  /**
   * Drop every actor's cached class rules. Used when the world rule set changes.
   * @returns {void}
   */
  static invalidateAllCaches() {
    this.#classRules = new WeakMap();
    this.#policyLists = new WeakMap();
    ATLAS.log(3, 'RuleSet caches cleared');
  }

  /**
   * Get the world rule set that new class rules start from.
   * @returns {string} The rule set ('legacy' or 'modern')
   */
  static getEffectiveRuleSet() {
    return game.settings.get(MODULE.ID, SETTINGS.SPELLCASTING_RULE_SET) || RULE_SETS.LEGACY;
  }

  /**
   * Default class rules for a rule set.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {string} ruleSet - 'legacy' or 'modern'
   * @returns {object} Default rules for the class
   */
  static getClassDefaults(actor, classIdentifier, ruleSet) {
    return RuleSet.#getClassDefaults(classIdentifier, ruleSet, RuleSet.#subclassOf(actor, classIdentifier));
  }

  /**
   * Get a single class rule property with a default fallback.
   * @param {object} actor - The actor to check
   * @param {string} classIdentifier - The class identifier
   * @param {string} property - The rule property to retrieve
   * @param {*} [defaultValue] - Default value if property is undefined
   * @returns {*} The rule property value or default
   */
  static getClassRule(actor, classIdentifier, property, defaultValue = null) {
    return this.getClassRules(actor, classIdentifier)?.[property] ?? defaultValue;
  }

  /**
   * Get class-specific rules for an actor, with fallback to defaults.
   * @param {object} actor - The actor to check
   * @param {string} classIdentifier - The class identifier
   * @returns {object} The class rules object
   */
  static getClassRules(actor, classIdentifier) {
    if (!this.#classRules.has(actor)) this.#classRules.set(actor, new Map());
    const actorCache = this.#classRules.get(actor);
    if (actorCache.has(classIdentifier)) return actorCache.get(classIdentifier);
    const stored = actor.spellcastingClasses?.[classIdentifier] ? actor.getFlag(MODULE.ID, FLAGS.CLASS_RULES)?.[classIdentifier] : null;
    const rules = { ...RuleSet.#getClassDefaults(classIdentifier, RuleSet.getEffectiveRuleSet(), RuleSet.#subclassOf(actor, classIdentifier)), ...stored };
    actorCache.set(classIdentifier, rules);
    return rules;
  }

  /**
   * Update class rules for a specific class on an actor.
   * @param {object} actor - The actor to update
   * @param {string} classIdentifier - The class identifier
   * @param {object} newRules - The new rules to apply
   * @returns {Promise<boolean>} True if rules were updated, false if cancelled
   */
  static async updateClassRules(actor, classIdentifier, newRules) {
    ATLAS.log(3, `Updating class rules`, { actorName: actor.name, actorId: actor.id, classIdentifier, newRules });
    if (!actor.getFlag(MODULE.ID, FLAGS.CLASS_RULES)?.[classIdentifier]) await RuleSet.initializeNewClasses(actor);
    const classRules = foundry.utils.deepClone(actor.getFlag(MODULE.ID, FLAGS.CLASS_RULES) || {});
    const currentRules = classRules[classIdentifier] ?? RuleSet.#getClassDefaults(classIdentifier, RuleSet.getEffectiveRuleSet(), RuleSet.#subclassOf(actor, classIdentifier));
    const nextRules = { ...currentRules, ...newRules };
    const sameList = (a = [], b = []) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    const listChanged = LIST_RULE_KEYS.some((key) => newRules[key] !== undefined && !sameList(currentRules[key], newRules[key]));
    if (listChanged) {
      ATLAS.log(3, `Spell lists changed, checking for affected spells`, { actorName: actor.name, classIdentifier });
      // Mirror the resolver: subclass lists only count when a class list is assigned
      const allowedLists = nextRules.customSpellList?.length ? [...nextRules.customSpellList, ...(nextRules.customSubclassSpellList || [])] : [];
      const affectedSpells = await RuleSet.#getAffectedSpellsByListChange(actor, classIdentifier, allowedLists);
      if (affectedSpells.length > 0) {
        ATLAS.log(3, `Found affected spells, requesting confirmation`, { actorName: actor.name, classIdentifier, affectedCount: affectedSpells.length });
        const shouldProceed = await RuleSet.#confirmSpellListChange(actor, classIdentifier, affectedSpells);
        if (!shouldProceed) {
          ATLAS.log(3, `User cancelled spell list change`, { actorName: actor.name, classIdentifier });
          return false;
        }
        await RuleSet.#unprepareAffectedSpells(actor, classIdentifier, affectedSpells);
      }
    }
    classRules[classIdentifier] = nextRules;
    await actor.update({ [`flags.${MODULE.ID}.${FLAGS.CLASS_RULES}`]: classRules, ...RuleSet.getLapsedSwapUpdates(actor, classRules) });
    ATLAS.log(3, `Class rules updated successfully`, { actorName: actor.name, classIdentifier });
    return true;
  }

  /**
   * Store class rules for newly detected spellcasting classes with the default class spell lists,
   * and assign the default subclass spell lists the first time each subclass is seen.
   * @param {object} actor - The actor to check
   * @param {object} [options] - Initialization options
   * @param {boolean} [options.defaultsOnly] - Only store rules for classes that have a default spell list to assign
   * @returns {Promise<void>}
   */
  static async initializeNewClasses(actor, { defaultsOnly = false } = {}) {
    const spellcastingClasses = ClassManager.detectSpellcastingClasses(actor);
    const existingRules = foundry.utils.deepClone(actor.getFlag(MODULE.ID, FLAGS.CLASS_RULES) || {});
    const ruleSet = RuleSet.getEffectiveRuleSet();
    let changed = false;
    const firstAssigned = [];
    for (const classId of Object.keys(spellcastingClasses)) {
      const classLists = getDefaultClassLists('class', classId);
      const subclassId = actor.classes?.[classId]?.subclass?.identifier;
      const subclassLists = getDefaultClassLists('subclass', subclassId);
      let rules = existingRules[classId];
      if (!rules) {
        if (defaultsOnly && !classLists.length && !subclassLists.length) continue;
        rules = existingRules[classId] = RuleSet.#getClassDefaults(classId, ruleSet, subclassId);
        rules.customSpellList = classLists;
        if (classLists.length) firstAssigned.push(classId);
        changed = true;
      }
      if (!subclassLists.length || rules.defaultSubclassListsFor === subclassId) continue;
      rules.defaultSubclassListsFor = subclassId;
      if (!rules.customSubclassSpellList?.length) rules.customSubclassSpellList = subclassLists;
      changed = true;
    }
    if (!changed) return;
    const grantedList = firstAssigned.length ? await syncGrantedSpellList(actor, { create: true }) : null;
    if (grantedList) for (const classId of firstAssigned) existingRules[classId].customSpellList.push(grantedList.uuid);
    await actor.setFlag(MODULE.ID, FLAGS.CLASS_RULES, existingRules);
    this.#classRules.delete(actor);
    ATLAS.log(3, 'Class rules initialized', { actorName: actor.name, classCount: Object.keys(spellcastingClasses).length });
  }

  /**
   * Get the subclass identifier of an actor's class, if any.
   * @private
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {string|undefined} The subclass identifier
   */
  static #subclassOf(actor, classIdentifier) {
    return actor.classes?.[classIdentifier]?.subclass?.identifier;
  }

  /**
   * Prepared spell cap for a class.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {number} The cap, 0 when the class has none
   */
  static getSpellCap(actor, classIdentifier) {
    const spellcastingData = actor.spellcastingClasses?.[classIdentifier];
    const prepared = spellcastingData?.preparation?.max ?? spellcastingData?.spellcasting?.preparation?.max ?? actor.system.attributes?.preparation?.max ?? 0;
    const baseMax = prepared || SpellManager.getScaleValue(actor, classIdentifier, 'spells-known');
    const bonus = RuleSet.getClassRule(actor, classIdentifier, CLASS_RULE_NAMES.SPELL_PREPARATION_BONUS, 0);
    return Math.max(0, baseMax + bonus);
  }

  /**
   * Class levels at which a class grants an Ability Score Improvement.
   * @param {object} classItem - The class item
   * @returns {number[]} Sorted levels
   */
  static getAsiLevels(classItem) {
    const advancements = classItem?.advancement?.byType?.AbilityScoreImprovement ?? [];
    const levels = advancements.flatMap((adv) => adv.levels ?? [adv.level]).filter(Number.isFinite);
    return [...new Set(levels)].sort((a, b) => a - b);
  }

  /**
   * What earns swaps under a class's rules.
   * @private
   * @param {object} rules - The class rules
   * @returns {{spell: object[], cantrip: object[]}} Triggers per kind, each `{mode, count, minLevel}`
   */
  static #getTriggers(rules) {
    const triggers = { spell: [], cantrip: [] };
    if (rules.spellSwapping && rules.spellSwapping !== SWAP_MODES.NONE) triggers.spell.push({ mode: rules.spellSwapping, count: rules.spellSwapCount, minLevel: 0 });
    const extra = rules.extraSpellSwap;
    if (extra?.mode && extra.mode !== SWAP_MODES.NONE) triggers.spell.push({ mode: extra.mode, count: extra.count ?? 0, minLevel: extra.minLevel ?? 0 });
    if (rules.cantripSwapping && rules.cantripSwapping !== SWAP_MODES.NONE) triggers.cantrip.push({ mode: rules.cantripSwapping, count: rules.cantripSwapCount, minLevel: 0 });
    return triggers;
  }

  /**
   * Update data that clears an actor's unspent swaps when new class rules no longer have the trigger that earned them.
   * @param {object} actor - The actor document
   * @param {Object<string, object>} classRules - The class rules about to be saved, keyed by class identifier
   * @returns {object} Flag updates to merge into the save
   */
  static getLapsedSwapUpdates(actor, classRules) {
    const allowances = actor.getFlag(MODULE.ID, FLAGS.PREP_ALLOWANCE) ?? {};
    const updates = {};
    for (const [classId, stored] of Object.entries(classRules)) {
      const triggers = RuleSet.#getTriggers({ ...RuleSet.getClassDefaults(actor, classId, RuleSet.getEffectiveRuleSet()), ...stored });
      for (const kind of Object.keys(triggers)) {
        for (const [mode, left] of Object.entries(allowances[classId]?.[kind] ?? {})) {
          if (left && !triggers[kind].some((t) => t.mode === mode)) updates[`flags.${MODULE.ID}.${FLAGS.PREP_ALLOWANCE}.${classId}.${kind}.${mode}`] = 0;
        }
      }
    }
    return updates;
  }

  /**
   * Compile class rules and system data into the referee's policy for one class.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {Promise<object|null>} Frozen policy, or null when the actor has no such spellcasting class:
   *   `{classId, level, capSpells, capCantrips, maxLevel, listUuids, bookUuids, triggers: {spell, cantrip}, school, fixed, isWizard, asiLevels}`
   */
  static async getPolicy(actor, classIdentifier) {
    const classItem = actor.spellcastingClasses?.[classIdentifier];
    if (!classItem) return null;
    const rules = RuleSet.getClassRules(actor, classIdentifier);
    const level = classItem.system?.levels ?? 0;
    const triggers = RuleSet.#getTriggers(rules);
    const schoolRule = rules.schoolRestriction;
    const school = schoolRule?.schools?.length ? { schools: [...schoolRule.schools], offSchoolAllowed: (schoolRule.offSchoolAt ?? []).filter((at) => at <= level).length } : null;
    const isWizard = ClassManager.getWizardEnabledClasses(actor).some((w) => w.identifier === classIdentifier);
    const lists = await RuleSet.#getPolicyLists(actor, classIdentifier, isWizard);
    return Object.freeze({
      classId: classIdentifier,
      level,
      capSpells: RuleSet.getSpellCap(actor, classIdentifier),
      capCantrips: SpellManager.getMaxCantrips(actor, classIdentifier),
      maxLevel: SpellDataManager._calculateMaxSpellLevel(actor, classIdentifier),
      listUuids: lists.listUuids,
      bookUuids: lists.bookUuids,
      triggers,
      school,
      fixed: new Set(SUBCLASS_FIXED_SPELLS[RuleSet.#subclassOf(actor, classIdentifier)] ?? []),
      isWizard,
      asiLevels: RuleSet.getAsiLevels(classItem)
    });
  }

  /**
   * Resolve and cache the list and spellbook membership for a policy.
   * @private
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {boolean} isWizard - Whether the class prepares from a spellbook
   * @returns {Promise<{listUuids: Set<string>, bookUuids: Set<string>|null}>} List membership
   */
  static async #getPolicyLists(actor, classIdentifier, isWizard) {
    if (!this.#policyLists.has(actor)) this.#policyLists.set(actor, new Map());
    const actorCache = this.#policyLists.get(actor);
    if (actorCache.has(classIdentifier)) return actorCache.get(classIdentifier);
    const listUuids = await getClassSpellList(classIdentifier, actor);
    const bookUuids = isWizard ? new Set(await WizardBook.getWizardSpellbook(actor, classIdentifier)) : null;
    const lists = { listUuids, bookUuids };
    actorCache.set(classIdentifier, lists);
    return lists;
  }

  /**
   * Get default rules for a class based on rule set.
   * @private
   * @param {string} classIdentifier - The class identifier
   * @param {string} ruleSet - The rule set to use ('legacy' or 'modern')
   * @param {string} [subclassIdentifier] - The class's subclass identifier, for subclass casters
   * @returns {object} Default rules for the class
   */
  static #getClassDefaults(classIdentifier, ruleSet, subclassIdentifier) {
    const defaults = {
      cantripSwapping: SWAP_MODES.NONE,
      spellSwapping: SWAP_MODES.NONE,
      spellSwapCount: 0,
      cantripSwapCount: 1,
      extraSpellSwap: null,
      schoolRestriction: null,
      ritualCasting: RITUAL_CASTING_MODES.NONE,
      showCantrips: true,
      customSpellList: [],
      customSubclassSpellList: [],
      spellPreparationBonus: 0,
      cantripPreparationBonus: 0,
      forceWizardMode: false,
      spellLearningCostMultiplier: WIZARD_DEFAULTS.SPELL_LEARNING_COST_MULTIPLIER,
      spellLearningTimeMultiplier: WIZARD_DEFAULTS.SPELL_LEARNING_TIME_MULTIPLIER
    };
    if (ruleSet === RULE_SETS.LEGACY) RuleSet.#applyLegacyDefaults(classIdentifier, defaults, subclassIdentifier);
    else if (ruleSet === RULE_SETS.MODERN) RuleSet.#applyModernDefaults(classIdentifier, defaults);
    return defaults;
  }

  /**
   * Apply legacy rule set defaults for a class.
   * @private
   * @param {string} classIdentifier - The class identifier
   * @param {object} defaults - The defaults object to modify
   * @param {string} [subclassIdentifier] - The class's subclass identifier
   * @returns {void}
   */
  static #applyLegacyDefaults(classIdentifier, defaults, subclassIdentifier) {
    defaults.cantripSwapping = SWAP_MODES.NONE;
    defaults.ritualCasting = RITUAL_CASTING_MODES.NONE;
    switch (classIdentifier) {
      case CLASS_IDENTIFIERS.WIZARD:
        defaults.spellSwapping = SWAP_MODES.LONG_REST;
        defaults.ritualCasting = RITUAL_CASTING_MODES.ALWAYS;
        defaults.showCantrips = true;
        break;
      case CLASS_IDENTIFIERS.CLERIC:
      case CLASS_IDENTIFIERS.DRUID:
        defaults.spellSwapping = SWAP_MODES.LONG_REST;
        defaults.ritualCasting = RITUAL_CASTING_MODES.PREPARED;
        defaults.showCantrips = true;
        break;
      case CLASS_IDENTIFIERS.PALADIN:
        defaults.spellSwapping = SWAP_MODES.LONG_REST;
        defaults.showCantrips = false;
        break;
      case CLASS_IDENTIFIERS.RANGER:
        defaults.spellSwapping = SWAP_MODES.LEVEL_UP;
        defaults.spellSwapCount = 1;
        defaults.showCantrips = false;
        break;
      case CLASS_IDENTIFIERS.BARD:
      case CLASS_IDENTIFIERS.SORCERER:
      case CLASS_IDENTIFIERS.WARLOCK:
        defaults.spellSwapping = SWAP_MODES.LEVEL_UP;
        defaults.spellSwapCount = 1;
        defaults.showCantrips = true;
        if (classIdentifier === CLASS_IDENTIFIERS.BARD) defaults.ritualCasting = RITUAL_CASTING_MODES.PREPARED;
        break;
      case CLASS_IDENTIFIERS.ARTIFICER:
        defaults.spellSwapping = SWAP_MODES.LONG_REST;
        defaults.showCantrips = true;
        break;
      default:
        defaults.spellSwapping = SWAP_MODES.LEVEL_UP;
        defaults.spellSwapCount = 1;
        defaults.showCantrips = true;
        break;
    }
    const schoolRule = SUBCLASS_SCHOOL_RULES[subclassIdentifier];
    if (schoolRule) defaults.schoolRestriction = foundry.utils.deepClone(schoolRule);
  }

  /**
   * Apply modern rule set defaults for a class.
   * @private
   * @param {string} classIdentifier - The class identifier
   * @param {object} defaults - The defaults object to modify
   * @returns {void}
   */
  static #applyModernDefaults(classIdentifier, defaults) {
    defaults.cantripSwapping = SWAP_MODES.LEVEL_UP;
    defaults.ritualCasting = RITUAL_CASTING_MODES.NONE;
    switch (classIdentifier) {
      case CLASS_IDENTIFIERS.WIZARD:
        defaults.cantripSwapping = SWAP_MODES.LONG_REST;
        defaults.spellSwapping = SWAP_MODES.LONG_REST;
        defaults.extraSpellSwap = { mode: SWAP_MODES.SHORT_REST, count: 1, minLevel: 5 };
        defaults.ritualCasting = RITUAL_CASTING_MODES.ALWAYS;
        defaults.showCantrips = true;
        break;
      case CLASS_IDENTIFIERS.CLERIC:
      case CLASS_IDENTIFIERS.DRUID:
        defaults.spellSwapping = SWAP_MODES.LONG_REST;
        defaults.showCantrips = true;
        break;
      case CLASS_IDENTIFIERS.PALADIN:
      case CLASS_IDENTIFIERS.RANGER:
        defaults.cantripSwapping = SWAP_MODES.NONE;
        defaults.spellSwapping = SWAP_MODES.LONG_REST;
        defaults.spellSwapCount = 1;
        defaults.showCantrips = false;
        break;
      case CLASS_IDENTIFIERS.ARTIFICER:
        defaults.cantripSwapping = SWAP_MODES.LONG_REST;
        defaults.spellSwapping = SWAP_MODES.LONG_REST;
        defaults.showCantrips = true;
        break;
      default:
        defaults.spellSwapping = SWAP_MODES.LEVEL_UP;
        defaults.spellSwapCount = 1;
        defaults.showCantrips = true;
        break;
    }
  }

  /**
   * Get spells that will be affected by changing a custom spell list.
   * @private
   * @param {object} actor - The actor to check
   * @param {string} classIdentifier - The class identifier
   * @param {string[]|null} newSpellListUuid - UUIDs of the new spell list(s)
   * @returns {Promise<object[]>} Array of affected spell data
   */
  static async #getAffectedSpellsByListChange(actor, classIdentifier, newSpellListUuid) {
    const preparedByClass = actor.getFlag(MODULE.ID, FLAGS.PREPARED_SPELLS_BY_CLASS) || {};
    const classPreparedSpells = preparedByClass[classIdentifier] || [];
    if (classPreparedSpells.length === 0) {
      ATLAS.log(3, `No prepared spells for class, no affected spells`, { actorName: actor.name, classIdentifier });
      return [];
    }
    let newSpellList = new Set();
    if (newSpellListUuid) {
      const validUuids = newSpellListUuid.filter((uuid) => uuid && typeof uuid === 'string');
      if (validUuids.length > 0) {
        ATLAS.log(3, `Loading ${validUuids.length} spell list(s) for affected spells check: ${validUuids.join(', ')}`);
        const spellListPromises = validUuids.map(async (uuid) => {
          const spellListDoc = await fromUuid(uuid);
          if (spellListDoc?.system?.spells?.size > 0) {
            ATLAS.log(3, `Loaded spell list for affected check: ${spellListDoc.name} (${spellListDoc.system.spells.size} spells)`);
            return spellListDoc.system.spells;
          } else return null;
        });
        const spellSets = (await Promise.all(spellListPromises)).filter((set) => set !== null);
        if (spellSets.length > 0) for (const spellSet of spellSets) for (const spell of spellSet) newSpellList.add(spell);
      }
    } else {
      newSpellList = await getClassSpellList(classIdentifier, actor);
    }
    const affectedSpells = [];
    for (const classSpellKey of classPreparedSpells) {
      const { spellUuid } = parseClassSpellKey(classSpellKey);
      if (!newSpellList.has(spellUuid)) {
        const spell = await fromUuid(spellUuid);
        if (spell) affectedSpells.push({ name: spell.name, uuid: spellUuid, level: spell.system.level, classSpellKey: classSpellKey });
      }
    }
    ATLAS.log(3, `Affected spells determined`, { actorName: actor.name, classIdentifier, affectedCount: affectedSpells.length });
    return affectedSpells;
  }

  /**
   * Show confirmation dialog for spell list change.
   * @private
   * @param {object} actor - The actor
   * @param {string} classIdentifier - The class identifier
   * @param {object[]} affectedSpells - Array of spells that will be unprepared
   * @returns {Promise<boolean>} Whether the user confirmed the change
   */
  static async #confirmSpellListChange(actor, classIdentifier, affectedSpells) {
    ATLAS.log(3, `Showing spell list change confirmation dialog`, { actorName: actor.name, classIdentifier, affectedCount: affectedSpells.length });
    const classItem = actor.spellcastingClasses?.[classIdentifier];
    const className = classItem?.name || classIdentifier;
    const cantripCount = affectedSpells.filter((s) => s.level === 0).length;
    const spellCount = affectedSpells.filter((s) => s.level > 0).length;
    const context = { className, totalAffected: affectedSpells.length, cantripCount, spellCount, affectedSpells };
    const content = await renderTemplate(TEMPLATES.DIALOGS.SPELL_LIST_CHANGE_CONFIRMATION, context);
    const result = await foundry.applications.api.DialogV2.wait({
      classes: ['spell-book'],
      window: { title: _loc('SPELLBOOK.SpellListChange.Title') },
      content: content,
      buttons: [
        { icon: 'fas fa-check', label: 'SPELLBOOK.SpellListChange.Proceed', action: 'confirm', className: 'dialog-button' },
        { icon: 'fas fa-times', label: 'ATLAS.Common.Cancel', action: 'cancel', className: 'dialog-button' }
      ],
      default: 'cancel',
      rejectClose: false
    });
    ATLAS.log(3, `User responded to spell list change confirmation`, { actorName: actor.name, classIdentifier, confirmed: result === 'confirm' });
    return result === 'confirm';
  }

  /**
   * Unprepare spells that are no longer available in the new spell list.
   * @private
   * @param {object} actor - The actor
   * @param {string} classIdentifier - The class identifier
   * @param {object[]} affectedSpells - Array of spells to unprepare
   * @returns {Promise<void>}
   */
  static async #unprepareAffectedSpells(actor, classIdentifier, affectedSpells) {
    ATLAS.log(3, `Unpreparing affected spells`, { actorName: actor.name, actorId: actor.id, classIdentifier, affectedCount: affectedSpells.length });
    const preparedByClass = actor.getFlag(MODULE.ID, FLAGS.PREPARED_SPELLS_BY_CLASS) || {};
    const classPreparedSpells = preparedByClass[classIdentifier] || [];
    const affectedKeys = new Set(affectedSpells.map((s) => s.classSpellKey));
    preparedByClass[classIdentifier] = classPreparedSpells.filter((key) => !affectedKeys.has(key));
    const allowance = SpellManager.getAllowance(actor, classIdentifier);
    allowance.baseline = allowance.baseline.filter((key) => !affectedKeys.has(key));
    await actor.update({ [`flags.${MODULE.ID}.${FLAGS.PREPARED_SPELLS_BY_CLASS}`]: preparedByClass, [`flags.${MODULE.ID}.${FLAGS.PREP_ALLOWANCE}.${classIdentifier}`]: allowance });
    const affectedUuids = new Set(affectedSpells.map((s) => s.uuid));
    const spellIdsToRemove = actor.items
      .filter((item) => {
        if (item.type !== 'spell') return false;
        const sourceId = item._stats?.compendiumSource || item.uuid;
        if (!affectedUuids.has(sourceId)) return false;
        if (ClassManager.getSpellClassIdentifier(item) !== classIdentifier) return false;
        const isGranted = !!item.flags?.dnd5e?.cachedFor;
        const isAlwaysPrepared = item.system?.prepared === 2;
        const isSpecialMode = [SPELL_MODE.INNATE, SPELL_MODE.AT_WILL].includes(item.system?.method);
        return !isGranted && !isAlwaysPrepared && !isSpecialMode;
      })
      .map((item) => item.id);
    if (spellIdsToRemove.length > 0) {
      ATLAS.log(3, `Removing ${spellIdsToRemove.length} spell items from actor`, { actorName: actor.name, classIdentifier });
      await actor.deleteEmbeddedDocuments('Item', spellIdsToRemove);
    }
    ATLAS.log(3, `Affected spells unprepared successfully`, { actorName: actor.name, classIdentifier, spellsRemoved: spellIdsToRemove.length });
  }
}
