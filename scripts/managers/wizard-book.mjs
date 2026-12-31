import {
  CLASS_IDENTIFIERS,
  CLASS_RULE_NAMES,
  ENFORCEMENT_MODES,
  FLAGS,
  FOLDER_TYPES,
  HOOKS,
  MODULE,
  PACK,
  SETTINGS,
  SPELL_LIST_TYPES,
  VIOLATIONS,
  WIZARD_DEFAULTS,
  WIZARD_SPELL_SOURCE
} from '../constants.mjs';
import { buildClassSpellKey } from '../data/class-spell-key.mjs';
import { getOrCreateSpellListFolder } from '../data/custom-lists.mjs';
import { resolveLinkedScrollSpell } from '../data/scroll-processor.mjs';
import { RuleSet } from './rule-set.mjs';
import { SpellManager } from './spell-manager.mjs';

/** @enum {string} Label key for each source a spell can be learned from. */
const LEARNED_LABEL_KEYS = {
  [WIZARD_SPELL_SOURCE.FREE]: 'SPELLBOOK.Wizard.LearnedFree',
  [WIZARD_SPELL_SOURCE.COPIED]: 'SPELLBOOK.Wizard.LearnedPurchased',
  [WIZARD_SPELL_SOURCE.SCROLL]: 'SPELLBOOK.Wizard.LearnedFromScroll'
};

/** Wizard Spellbook Manager — journal-based wizard spell management. */
export class WizardBook {
  /** @type {WeakMap<object, Map<string, object>>} Actor -> class identifier -> spellbook journal */
  static #journalCache = new WeakMap();

  /** @type {WeakMap<object, Map<string, string[]>>} Actor -> class identifier -> spell UUIDs in the spellbook */
  static #spellbookCache = new WeakMap();

  /** @type {WeakMap<object, Set<string>>} Actor -> class identifiers whose wizard flags have been seeded */
  static #flagsInitialized = new WeakMap();

  /**
   * Get all spell UUIDs in a wizard's spellbook for a class.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @returns {Promise<string[]>} Array of spell UUIDs
   */
  static async getWizardSpellbook(actor, classId) {
    const cached = this.#spellbookCache.get(actor)?.get(classId);
    if (cached) return cached;
    const journal = await this.#getOrCreateSpellbookJournal(actor, classId);
    if (!journal) return [];
    const page = journal.pages?.find((p) => p.type === 'spells');
    if (!page) return [];
    const spells = Array.from(page.system?.spells || []);
    if (!this.#spellbookCache.has(actor)) this.#spellbookCache.set(actor, new Map());
    this.#spellbookCache.get(actor).set(classId, spells);
    return spells;
  }

  /**
   * Check if a spell is in the wizard's spellbook.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @param {string} spellUuid - UUID of the spell
   * @returns {Promise<boolean>} Whether the spell is in the spellbook
   */
  static async isSpellInSpellbook(actor, classId, spellUuid) {
    const spells = await this.getWizardSpellbook(actor, classId);
    return spells.includes(spellUuid);
  }

  /**
   * Add a spell to the wizard's spellbook journal.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @param {string} spellUuid - UUID of the spell to add
   * @param {string} [source] - Source type (free, copied, scroll)
   * @param {object} [metadata] - Additional metadata (cost, timeSpent)
   * @returns {Promise<boolean>} Success state
   */
  static async addSpellToSpellbook(actor, classId, spellUuid, source = WIZARD_SPELL_SOURCE.FREE, metadata = null) {
    ATLAS.log(3, 'Adding spell to spellbook', { actorName: actor.name, classId, spellUuid, source });
    await this.#ensureFlagsInitialized(actor, classId);
    const journal = await this.#getOrCreateSpellbookJournal(actor, classId);
    const page = journal?.pages?.find((p) => p.type === 'spells');
    if (!page) {
      ATLAS.log(2, `No spells page on the spellbook journal for ${actor.name}`, { classId });
      return false;
    }
    const spells = page.system.spells || new Set();
    spells.add(spellUuid);
    await page.update({ 'system.spells': spells });
    if (source === WIZARD_SPELL_SOURCE.COPIED || source === WIZARD_SPELL_SOURCE.SCROLL) {
      const entry = { spellUuid, dateCopied: Date.now(), cost: metadata?.cost || 0, timeSpent: metadata?.timeSpent || 0, fromScroll: source === WIZARD_SPELL_SOURCE.SCROLL };
      const flag = `${FLAGS.WIZARD_COPIED_SPELLS}_${classId}`;
      const copiedSpells = actor.getFlag(MODULE.ID, flag) || [];
      copiedSpells.push(entry);
      await actor.setFlag(MODULE.ID, flag, copiedSpells);
    }
    this.#invalidateSpellbookCache(actor, classId);
    const spell = fromUuidSync(spellUuid);
    Hooks.callAll(HOOKS.SPELL_LEARNED, { actor, classId, spellUuid, source, name: spell?.name ?? null, school: spell?.system?.school ?? null, level: spell?.system?.level ?? null });
    return true;
  }

  /**
   * Remove a spell from the wizard's spellbook journal.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @param {string} spellUuid - UUID of the spell to remove
   * @returns {Promise<boolean>} Success state
   */
  static async removeSpellFromSpellbook(actor, classId, spellUuid) {
    ATLAS.log(3, 'Removing spell from spellbook', { actorName: actor.name, classId, spellUuid });
    await this.#ensureFlagsInitialized(actor, classId);
    const journal = await this.#findSpellbookJournal(actor, classId);
    if (!journal) {
      ATLAS.log(2, `No spellbook journal for ${actor.name}; nothing to remove`, { classId });
      return false;
    }
    const page = journal.pages?.find((p) => p.type === 'spells');
    if (!page) {
      ATLAS.log(2, `No spells page on the spellbook journal for ${actor.name}`, { classId });
      return false;
    }
    const spells = page.system.spells || new Set();
    if (!spells.has(spellUuid)) return false;
    spells.delete(spellUuid);
    await page.update({ 'system.spells': spells });
    const flag = `${FLAGS.WIZARD_COPIED_SPELLS}_${classId}`;
    const copiedSpells = actor.getFlag(MODULE.ID, flag) || [];
    const filtered = copiedSpells.filter((s) => s.spellUuid !== spellUuid);
    if (filtered.length !== copiedSpells.length) await actor.setFlag(MODULE.ID, flag, filtered);
    this.#invalidateSpellbookCache(actor, classId);
    return true;
  }

  /**
   * Learn a spell: fires the cancellable `preLearnSpell` hook, deducts currency for paid copies, then adds the spell.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @param {string} spellUuid - UUID of the spell to copy
   * @param {number} cost - Cost in base currency
   * @param {number|string} time - Time spent copying
   * @param {string} [source] - Source type (free, copied, scroll)
   * @param {object} [options] - Copy options
   * @param {boolean} [options.override] - Allow a free copy past the free count in `block` mode
   * @returns {Promise<boolean>} Success state
   */
  static async copySpell(actor, classId, spellUuid, cost, time, source = WIZARD_SPELL_SOURCE.COPIED, { override = false } = {}) {
    ATLAS.log(3, 'Copying spell to spellbook', { actorName: actor.name, classId, spellUuid, cost, time, source });
    if (source === WIZARD_SPELL_SOURCE.FREE && !(await this.#refereeFreeCopy(actor, classId, spellUuid, override))) return false;
    const costs = { cost, time };
    if (Hooks.call(HOOKS.PRE_LEARN_SPELL, { actor, classId, spellUuid, source, costs }) === false) return false;
    if (source !== WIZARD_SPELL_SOURCE.FREE && game.settings.get(MODULE.ID, SETTINGS.DEDUCT_SPELL_LEARNING_COST) && costs.cost > 0) {
      const success = await this.#deductCurrency(actor, costs.cost);
      if (!success) return false;
    }
    const metadata = source === WIZARD_SPELL_SOURCE.FREE ? null : { cost: costs.cost, timeSpent: costs.time };
    return this.addSpellToSpellbook(actor, classId, spellUuid, source, metadata);
  }

  /**
   * Check a free copy against the free-spell count.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @param {string} spellUuid - UUID of the spell to copy
   * @param {boolean} override - Copy past the count anyway
   * @returns {Promise<boolean>} Whether the copy may proceed
   * @private
   */
  static async #refereeFreeCopy(actor, classId, spellUuid, override) {
    const spell = await fromUuid(spellUuid);
    if (!spell?.system?.level || (await this.getRemainingFreeSpells(actor, classId)) > 0) return true;
    const mode = SpellManager.getEnforcementMode(actor);
    if (mode === ENFORCEMENT_MODES.OFF) return true;
    const violation = { key: buildClassSpellKey(classId, spellUuid), code: VIOLATIONS.OVER_FREE_COPIES, data: { max: this.getMaxSpellsAllowed(actor, classId) } };
    const allowed = override || game.user.isGM || mode !== ENFORCEMENT_MODES.BLOCK;
    if (!allowed) {
      ui.notifications.warn(SpellManager.describeViolation(violation));
      return false;
    }
    const className = actor.spellcastingClasses?.[classId]?.name ?? classId;
    await SpellManager.sendNotification({ actor, classChanges: { [classId]: { className, receipt: { violations: [violation], override: mode === ENFORCEMENT_MODES.BLOCK } } } });
    return true;
  }

  /**
   * Learn the spell a scroll is linked to, then optionally consume the scroll.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @param {object} scroll - The scroll item owned by the actor
   * @param {object} [options] - Learn options
   * @param {boolean} [options.consume] - Override the consume-scrolls setting
   * @returns {Promise<boolean>} Success state
   */
  static async learnFromScroll(actor, classId, scroll, { consume } = {}) {
    const linked = await resolveLinkedScrollSpell(scroll);
    if (!linked) {
      ATLAS.log(2, `Scroll "${scroll?.name}" has no resolvable linked spell`);
      return false;
    }
    const charge = game.settings.get(MODULE.ID, SETTINGS.CHARGE_SCROLL_LEARNING_COST);
    const cost = charge ? (await this.getCopyingCost(actor, classId, linked.spell)).cost : 0;
    const time = this.getCopyingMinutes(actor, classId, linked.spell);
    const learned = await this.copySpell(actor, classId, linked.spellUuid, cost, time, WIZARD_SPELL_SOURCE.SCROLL);
    if (!learned) return false;
    if (consume ?? game.settings.get(MODULE.ID, SETTINGS.CONSUME_SCROLLS_WHEN_LEARNING)) {
      const qty = scroll.system?.quantity ?? 1;
      if (qty <= 1) await scroll.delete();
      else await scroll.update({ 'system.quantity': qty - 1 });
    }
    return true;
  }

  /**
   * Calculate the cost to copy a spell, accounting for free spells.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @param {object} spell - The spell document
   * @returns {Promise<object>} { cost, isFree }
   */
  static async getCopyingCost(actor, classId, spell) {
    const isFree = await this.isSpellFree(actor, classId, spell);
    if (isFree) return { cost: 0, isFree: true };
    const multiplier = RuleSet.getClassRule(actor, classId, CLASS_RULE_NAMES.SPELL_LEARNING_COST_MULTIPLIER, WIZARD_DEFAULTS.SPELL_LEARNING_COST_MULTIPLIER);
    const cost = spell.system.level === 0 ? 0 : spell.system.level * multiplier;
    return { cost, isFree: false };
  }

  /**
   * Calculate the time to copy a spell, in minutes.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @param {object} spell - The spell document
   * @returns {number} Copy duration in minutes
   */
  static getCopyingMinutes(actor, classId, spell) {
    const multiplier = RuleSet.getClassRule(actor, classId, CLASS_RULE_NAMES.SPELL_LEARNING_TIME_MULTIPLIER, WIZARD_DEFAULTS.SPELL_LEARNING_TIME_MULTIPLIER);
    return spell.system.level === 0 ? 1 : spell.system.level * multiplier;
  }

  /**
   * Format a copy duration for display. Legacy copy records store a pre-formatted string, which passes through unchanged.
   * @param {number|string} minutes - Copy duration in minutes
   * @returns {string} Formatted time string
   */
  static formatCopyingTime(minutes) {
    if (typeof minutes !== 'number') return minutes ?? '';
    const { value, unit } = dnd5e.utils.convertTime(minutes, 'minute');
    return dnd5e.utils.formatTime(value, unit);
  }

  /**
   * Get the maximum number of spells allowed in the spellbook.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @returns {number} Maximum spells allowed
   */
  static getMaxSpellsAllowed(actor, classId) {
    const classData = actor.spellcastingClasses?.[classId];
    if (!classData) return 0;
    const wizardLevel = classData.system?.levels || 1;
    const startingSpells = RuleSet.getClassRule(actor, classId, CLASS_RULE_NAMES.STARTING_SPELLS, WIZARD_DEFAULTS.STARTING_SPELLS);
    const spellsPerLevel = RuleSet.getClassRule(actor, classId, CLASS_RULE_NAMES.SPELLS_PER_LEVEL, WIZARD_DEFAULTS.SPELLS_PER_LEVEL);
    return startingSpells + Math.max(0, wizardLevel - 1) * spellsPerLevel;
  }

  /**
   * Get the number of free spells already used.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @returns {Promise<number>} Number of free spells used
   */
  static async getUsedFreeSpells(actor, classId) {
    const allSpells = await this.getWizardSpellbook(actor, classId);
    const flag = `${FLAGS.WIZARD_COPIED_SPELLS}_${classId}`;
    const copiedSpells = actor.getFlag(MODULE.ID, flag) || [];
    const paidUuids = new Set(copiedSpells.map((s) => s.spellUuid));
    return allSpells.filter((uuid) => !paidUuids.has(uuid)).length;
  }

  /**
   * Get the number of free spells remaining.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @returns {Promise<number>} Number of free spells remaining
   */
  static async getRemainingFreeSpells(actor, classId) {
    const max = this.getMaxSpellsAllowed(actor, classId);
    const used = await this.getUsedFreeSpells(actor, classId);
    return Math.max(0, max - used);
  }

  /**
   * Check if a spell would be free to copy.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @param {object} spell - The spell document
   * @returns {Promise<boolean>} Whether the spell would be free
   */
  static async isSpellFree(actor, classId, spell) {
    if (spell.system.level === 0) return true;
    return (await this.getRemainingFreeSpells(actor, classId)) > 0;
  }

  /**
   * Get the learning source for a spell in the spellbook.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @param {string} spellUuid - UUID of the spell
   * @returns {string} Source type (free, copied, scroll)
   */
  static getSpellLearningSource(actor, classId, spellUuid) {
    const flag = `${FLAGS.WIZARD_COPIED_SPELLS}_${classId}`;
    const copiedSpells = actor.getFlag(MODULE.ID, flag) || [];
    const entry = copiedSpells.find((s) => s.spellUuid === spellUuid);
    if (!entry) return WIZARD_SPELL_SOURCE.FREE;
    return entry.fromScroll ? WIZARD_SPELL_SOURCE.SCROLL : WIZARD_SPELL_SOURCE.COPIED;
  }

  /**
   * Get the localization key for a learning source label.
   * @param {string} source - The learning source
   * @returns {string} Localization key
   */
  static getLearnedLabelKey(source) {
    return LEARNED_LABEL_KEYS[source] ?? LEARNED_LABEL_KEYS[WIZARD_SPELL_SOURCE.FREE];
  }

  /**
   * Invalidate all caches for an actor.
   * @param {object} actor - The actor document
   */
  static invalidateCache(actor) {
    this.#journalCache.delete(actor);
    this.#spellbookCache.delete(actor);
    RuleSet.invalidatePolicyLists(actor);
    ATLAS.log(3, 'WizardBook cache invalidated', { actorName: actor.name });
  }

  /** Drop every actor's cached spellbook, e.g. when a spellbook page changes. */
  static invalidateAllCaches() {
    this.#journalCache = new WeakMap();
    this.#spellbookCache = new WeakMap();
    ATLAS.log(3, 'WizardBook: all caches invalidated');
  }

  /**
   * Find the actor's spellbook journal for a class in the custom pack.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @returns {Promise<object|null>} The journal document or null
   * @private
   */
  static async #findSpellbookJournal(actor, classId) {
    const cached = this.#journalCache.get(actor)?.get(classId);
    if (cached) return cached;
    const pack = game.packs.get(PACK.SPELLS);
    const index = await pack.getIndex({ fields: ['flags'] });
    for (const entry of index) {
      const flags = entry.flags?.[MODULE.ID];
      if (flags?.actorId === actor.id && flags?.classIdentifier === classId) {
        const doc = await pack.getDocument(entry._id);
        if (!this.#journalCache.has(actor)) this.#journalCache.set(actor, new Map());
        this.#journalCache.get(actor).set(classId, doc);
        return doc;
      }
    }
    return null;
  }

  /**
   * Create a new spellbook journal for the actor and class.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @returns {Promise<object>} The created journal
   * @private
   */
  static async #createSpellbookJournal(actor, classId) {
    ATLAS.log(3, 'Creating spellbook journal', { actorName: actor.name, classId });
    const folder = await getOrCreateSpellListFolder(FOLDER_TYPES.ACTOR_SPELLBOOK);
    const classData = actor.spellcastingClasses?.[classId];
    const className = classData?.name || classId;
    const journalName = classId === CLASS_IDENTIFIERS.WIZARD ? actor.name : `${actor.name} (${className})`;
    const actorOwnership = actor.ownership || {};
    const ownerUserIds = Object.keys(actorOwnership).filter((id) => id !== 'default' && actorOwnership[id] === CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER);
    const ownership = { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.NONE, [game.user.id]: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER };
    for (const id of ownerUserIds) ownership[id] = 3;
    const cleanName = actor.name.toLowerCase().replace(/[^\da-z]/g, '-');
    const identifier = `${cleanName}-${classId}-spellbook`;
    const journal = await JournalEntry.create(
      {
        name: journalName,
        folder: folder?.id || null,
        ownership,
        flags: { [MODULE.ID]: { actorId: actor.id, classIdentifier: classId, [FLAGS.IS_ACTOR_SPELLBOOK]: true, creationDate: Date.now() } },
        pages: [
          {
            name: _loc('SPELLBOOK.Journal.PageTitle', { name: journalName }),
            type: 'spells',
            ownership,
            flags: { [MODULE.ID]: { [FLAGS.IS_ACTOR_SPELLBOOK]: true, actorId: actor.id, classIdentifier: classId } },
            system: { identifier, type: SPELL_LIST_TYPES.ACTOR_SPELLBOOK, description: _loc('SPELLBOOK.Journal.SpellbookDescription', { name: journalName }), spells: new Set() }
          }
        ]
      },
      { pack: PACK.SPELLS }
    );
    if (!this.#journalCache.has(actor)) this.#journalCache.set(actor, new Map());
    this.#journalCache.get(actor).set(classId, journal);
    return journal;
  }

  /**
   * Get or create the actor's spellbook journal for a class.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @returns {Promise<object|null>} The journal document
   * @private
   */
  static async #getOrCreateSpellbookJournal(actor, classId) {
    const existing = await this.#findSpellbookJournal(actor, classId);
    if (existing) return existing;
    return this.#createSpellbookJournal(actor, classId);
  }

  /**
   * Ensure wizard flags are initialized on the actor for a class.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @private
   */
  static async #ensureFlagsInitialized(actor, classId) {
    if (!this.#flagsInitialized.has(actor)) this.#flagsInitialized.set(actor, new Set());
    const initialized = this.#flagsInitialized.get(actor);
    if (initialized.has(classId)) return;
    const flag = `${FLAGS.WIZARD_COPIED_SPELLS}_${classId}`;
    if (!actor.flags?.[MODULE.ID]?.[flag]) await actor.update({ [`flags.${MODULE.ID}.${flag}`]: [] });
    initialized.add(classId);
  }

  /**
   * Sum an actor's currency, converted to base currency units.
   * @param {object} actor - The actor document
   * @returns {number} Total wealth in base currency units
   */
  static getTotalWealth(actor) {
    const actorCurrency = actor?.system?.currency || {};
    let total = 0;
    for (const [type, config] of Object.entries(CONFIG.DND5E.currencies)) if (config.conversion) total += (actorCurrency[type] || 0) / config.conversion;
    return total;
  }

  /**
   * Check whether an actor can pay a cost in the default currency, accounting for change-making.
   * @param {object} actor - The actor document
   * @param {number} cost - Cost in default currency units
   * @returns {boolean} Whether the actor can pay
   */
  static canAfford(actor, cost) {
    if (cost <= 0) return true;
    return !dnd5e.applications.CurrencyManager.getActorCurrencyUpdates(actor, cost, CONFIG.DND5E.defaultCurrency).remainder;
  }

  /**
   * Deduct currency from the actor for spell copying costs.
   * @param {object} actor - The actor document
   * @param {number} cost - Cost in default currency units
   * @returns {Promise<boolean>} Whether deduction succeeded
   * @private
   */
  static async #deductCurrency(actor, cost) {
    const { remainder, system } = dnd5e.applications.CurrencyManager.getActorCurrencyUpdates(actor, cost, CONFIG.DND5E.defaultCurrency);
    if (remainder) {
      const wealth = this.getTotalWealth(actor);
      ATLAS.log(2, `Insufficient currency to copy a spell: ${actor.name} needs ${cost} but holds ${wealth.toFixed(2)}`);
      ui.notifications.warn(_loc('SPELLBOOK.Wizard.CannotAfford', { shortfall: Math.ceil(cost - wealth) }));
      return false;
    }
    await actor.update({ system });
    return true;
  }

  /**
   * Invalidate spellbook cache for a specific class.
   * @param {object} actor - The actor document
   * @param {string} classId - The class identifier
   * @private
   */
  static #invalidateSpellbookCache(actor, classId) {
    if (this.#spellbookCache.has(actor)) this.#spellbookCache.get(actor).delete(classId);
    RuleSet.invalidatePolicyLists(actor);
  }
}
