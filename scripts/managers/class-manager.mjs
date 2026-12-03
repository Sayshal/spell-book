import { CLASS_IDENTIFIERS, FLAGS, MODULE, SOURCE_PREFIXES, SPELL_MODE } from '../constants.mjs';

/** Manages spellcasting class detection, configuration, and identifier resolution. */
export class ClassManager {
  /** @type {WeakMap<object, Object<string, object>>} Actor -> detected spellcasting classes, keyed by identifier */
  static #classCache = new WeakMap();

  /** @type {WeakMap<object, object[]>} Actor -> classes that behave as wizards, natural or forced */
  static #wizardCache = new WeakMap();

  /**
   * Detect spellcasting classes on an actor. Cached per actor reference.
   * @param {object} actor - The actor document
   * @returns {Object<string, object>} Map of identifier → class info
   */
  static detectSpellcastingClasses(actor) {
    if (this.#classCache.has(actor)) return this.#classCache.get(actor);
    ATLAS.log(3, 'Detecting spellcasting classes', { actorName: actor.name });
    const classes = {};
    if (!actor.spellcastingClasses) {
      this.#classCache.set(actor, classes);
      return classes;
    }
    for (const [identifier, classItem] of Object.entries(actor.spellcastingClasses)) {
      const spellcastingConfig = classItem.spellcasting;
      if (!spellcastingConfig) continue;
      const spellcastingSource = this.#resolveSpellcastingSource(classItem);
      classes[identifier] = {
        name: classItem.name,
        uuid: classItem.uuid,
        id: classItem.id,
        img: classItem.img,
        spellcasting: spellcastingConfig,
        spellcastingSource,
        type: spellcastingConfig?.type || 'leveled',
        progression: spellcastingConfig?.progression || 'none',
        preparationMode: this.getClassPreparationMode(spellcastingConfig),
        ritualRules: this.getClassRitualRules(identifier)
      };
    }
    this.#classCache.set(actor, classes);
    ATLAS.log(3, 'Spellcasting classes detected', { actorName: actor.name, classCount: Object.keys(classes).length, classIds: Object.keys(classes) });
    return classes;
  }

  /**
   * Get wizard-enabled classes for an actor. Cached per actor reference.
   * @param {object} actor - The actor document
   * @returns {object[]} Array of { identifier, classItem, isNaturalWizard, isForceWizard }
   */
  static getWizardEnabledClasses(actor) {
    if (this.#wizardCache.has(actor)) return this.#wizardCache.get(actor);
    const result = [];
    const classRules = actor.getFlag(MODULE.ID, FLAGS.CLASS_RULES) || {};
    if (actor.spellcastingClasses) {
      for (const [identifier, classData] of Object.entries(actor.spellcastingClasses)) {
        const isNaturalWizard = identifier === CLASS_IDENTIFIERS.WIZARD;
        const isForceWizard = classRules[identifier]?.forceWizardMode === true;
        if (isNaturalWizard || isForceWizard) result.push({ identifier, classItem: classData, isNaturalWizard, isForceWizard });
      }
    }
    this.#wizardCache.set(actor, result);
    ATLAS.log(3, 'Wizard classes detected', { actorName: actor.name, count: result.length });
    return result;
  }

  /**
   * Get spellcasting configuration for a class.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {object|null} Spellcasting configuration or null
   */
  static getSpellcastingConfig(actor, classIdentifier) {
    return this.detectSpellcastingClasses(actor)[classIdentifier]?.spellcasting ?? null;
  }

  /**
   * Get the item that provides spellcasting for a class (main class or subclass).
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {object|null} The source item or null
   */
  static getSpellcastingSourceItem(actor, classIdentifier) {
    return this.detectSpellcastingClasses(actor)[classIdentifier]?.spellcastingSource ?? null;
  }

  /**
   * Get effective class levels for spellcasting.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {number} Class levels or 0
   */
  static getSpellcastingLevels(actor, classIdentifier) {
    return actor.spellcastingClasses?.[classIdentifier]?.system?.levels ?? 0;
  }

  /**
   * Determine the preparation mode from a spellcasting configuration.
   * @param {object} spellcastingConfig - The spellcasting configuration object
   * @returns {string} The class's spellcasting method key, or 'spell'
   */
  static getClassPreparationMode(spellcastingConfig) {
    return spellcastingConfig?.type ?? SPELL_MODE.SPELL;
  }

  /**
   * Determine ritual casting rules for a class.
   * @param {string} classIdentifier - The class identifier
   * @returns {object} { canCastRituals, mustPrepare, fromSpellbook }
   */
  static getClassRitualRules(classIdentifier) {
    const rules = { canCastRituals: false, mustPrepare: false, fromSpellbook: false };
    if (classIdentifier === CLASS_IDENTIFIERS.WIZARD) {
      rules.canCastRituals = true;
      rules.fromSpellbook = true;
    } else if ([CLASS_IDENTIFIERS.CLERIC, CLASS_IDENTIFIERS.DRUID, CLASS_IDENTIFIERS.BARD].includes(classIdentifier)) {
      rules.canCastRituals = true;
      rules.mustPrepare = true;
    }
    return rules;
  }

  /**
   * Get the class identifier for a spell.
   * @param {object} spell - Spell document or plain clone
   * @returns {string} The class identifier or empty string
   */
  static getSpellClassIdentifier(spell) {
    if (!spell) return '';
    const sourceItem = spell.system?.sourceItem;
    if (typeof sourceItem === 'string' && sourceItem.startsWith(SOURCE_PREFIXES.CLASS)) return sourceItem.slice(SOURCE_PREFIXES.CLASS.length);
    if (typeof spell.system?.classIdentifier === 'string' && spell.system.classIdentifier) return spell.system.classIdentifier;
    if (typeof spell._classContext === 'string' && spell._classContext) return spell._classContext;
    return '';
  }

  /**
   * Invalidate all cached data for an actor.
   * @param {object} actor - The actor document
   */
  static invalidateCache(actor) {
    this.#classCache.delete(actor);
    this.#wizardCache.delete(actor);
    ATLAS.log(3, 'ClassManager cache invalidated', { actorName: actor.name });
  }

  /**
   * Resolve which item provides spellcasting for a class entry.
   * @param {object} classItem - Class entry from actor.spellcastingClasses
   * @returns {object} The class or subclass item that provides spellcasting
   * @private
   */
  static #resolveSpellcastingSource(classItem) {
    const subclass = classItem.subclass ?? classItem._classLink;
    if (subclass?.system?.spellcasting?.progression && subclass.system.spellcasting.progression !== 'none') return subclass;
    return classItem;
  }
}
