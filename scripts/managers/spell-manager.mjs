import {
  CARRYOVER_MODES,
  CLASS_RULE_NAMES,
  ENFORCEMENT_MODES,
  FLAGS,
  HOOKS,
  MESSAGE_TYPES,
  MODULE,
  RITUAL_CASTING_MODES,
  SETTINGS,
  SPELL_MODE,
  SWAP_MODES,
  TEMPLATES,
  VIOLATIONS
} from '../constants.mjs';
import { buildClassSpellKey, parseClassSpellKey } from '../data/class-spell-key.mjs';
import { syncGrantedSpellList } from '../data/custom-lists.mjs';
import { ClassManager } from './class-manager.mjs';
import { RuleSet } from './rule-set.mjs';

const { renderTemplate } = foundry.applications.handlebars;

/** @type {string[]} Budget buckets, in the order a save debits them */
const DEBIT_ORDER = [SWAP_MODES.LEVEL_UP, SWAP_MODES.ASI, SWAP_MODES.SHORT_REST, SWAP_MODES.LONG_REST];

/** @type {string[]} Budget buckets a level-down or an expiring carryover clears */
export const LEVEL_BUCKETS = [SWAP_MODES.LEVEL_UP, SWAP_MODES.ASI];

/** @type {string[]} Spell kinds the referee budgets separately */
const KINDS = ['spell', 'cantrip'];

/**
 * Resolve the canonical compendium UUID for a spell, handling owned copies.
 * @param {object|string} spellOrUuid - Spell document or UUID string
 * @returns {string|null} Canonical UUID
 */
export function getCanonicalSpellUuid(spellOrUuid) {
  if (!spellOrUuid) return null;
  const uuid = typeof spellOrUuid === 'string' ? spellOrUuid : spellOrUuid?.uuid;
  if (!uuid) return null;
  if (typeof spellOrUuid === 'object') {
    if (spellOrUuid.compendiumUuid) return spellOrUuid.compendiumUuid;
    if (spellOrUuid._stats?.compendiumSource) return spellOrUuid._stats.compendiumSource;
    if (spellOrUuid.flags?.core?.sourceId) return spellOrUuid.flags.core.sourceId;
    return spellOrUuid.uuid || null;
  }
  const parsed = foundry.utils.parseUuid(uuid);
  if (parsed.collection?.collection) return uuid;
  const doc = fromUuidSync(uuid);
  return doc?._stats?.compendiumSource || doc?.flags?.core?.sourceId || uuid;
}

/**
 * Build the sourceItem string for class-attributed spells.
 * @param {string} classId - The class identifier
 * @returns {string} Source item string (e.g. "class:wizard")
 */
export function buildClassSourceItem(classId) {
  return classId ? `class:${classId}` : '';
}

/** Spell Manager — static class for spell preparation, cantrip limits, and the preparation referee. */
export class SpellManager {
  /** @type {WeakMap<object, Map<string, object>>} Actor -> class identifier -> resolved enforcement settings */
  static #settingsCache = new WeakMap();

  /** @type {Map<string, Promise>} Pending allowance credits per actor and class */
  static #creditQueue = new Map();

  /** @type {WeakMap<object, Map<string, number>>} Actor -> class identifier -> maximum cantrips allowed */
  static #cantripMaxCache = new WeakMap();

  /** @type {WeakMap<object, Map<string, number>>} Actor -> class identifier -> cantrips currently prepared */
  static #cantripCountCache = new WeakMap();

  /** @type {Map<string, {level: number, school: string, identifier: string}>} Spell UUID -> metadata loaded by primeSpellMeta */
  static #spellMeta = new Map();

  /**
   * Get cantrip and spell enforcement settings for a class.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {object} Settings including cantripSwapping, spellSwapping, ritualCasting, showCantrips, behavior
   */
  static getSettings(actor, classIdentifier) {
    if (!this.#settingsCache.has(actor)) this.#settingsCache.set(actor, new Map());
    const cache = this.#settingsCache.get(actor);
    if (cache.has(classIdentifier)) return cache.get(classIdentifier);
    const classRules = RuleSet.getClassRules(actor, classIdentifier);
    const settings = {
      cantripSwapping: classRules.cantripSwapping || SWAP_MODES.NONE,
      spellSwapping: classRules.spellSwapping || SWAP_MODES.NONE,
      ritualCasting: classRules.ritualCasting || RITUAL_CASTING_MODES.NONE,
      showCantrips: classRules.showCantrips !== false,
      notifyGm: actor.getFlag(MODULE.ID, FLAGS.NOTIFY_GM) ?? game.settings.get(MODULE.ID, SETTINGS.NOTIFY_GM_ON_SPELL_CHANGES)
    };
    cache.set(classIdentifier, settings);
    return settings;
  }

  /**
   * Invalidate all caches for an actor.
   * @param {object} actor - The actor document
   */
  static invalidateCache(actor) {
    this.#settingsCache.delete(actor);
    this.#cantripMaxCache.delete(actor);
    this.#cantripCountCache.delete(actor);
    ATLAS.log(3, 'SpellManager cache invalidated', { actorName: actor.name });
  }

  /**
   * Drop every actor's cached data. Used when a world setting the caches read changes.
   * @returns {void}
   */
  static invalidateAllCaches() {
    this.#settingsCache = new WeakMap();
    this.#cantripMaxCache = new WeakMap();
    this.#cantripCountCache = new WeakMap();
    ATLAS.log(3, 'SpellManager caches cleared');
  }

  /**
   * Get current count of prepared cantrips for a class.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {number} Currently prepared cantrips for this class
   */
  static getCurrentCantripCount(actor, classIdentifier) {
    if (!this.#cantripCountCache.has(actor)) this.#cantripCountCache.set(actor, new Map());
    const cache = this.#cantripCountCache.get(actor);
    if (cache.has(classIdentifier)) return cache.get(classIdentifier);
    const count = actor.items.reduce((n, i) => {
      return n + (i.type === 'spell' && i.system.level === 0 && i.system.prepared === 1 && ClassManager.getSpellClassIdentifier(i) === classIdentifier ? 1 : 0);
    }, 0);
    cache.set(classIdentifier, count);
    return count;
  }

  /**
   * Get maximum cantrips for a class (cached).
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {number} Maximum allowed cantrips
   */
  static getMaxCantrips(actor, classIdentifier) {
    if (!this.#cantripMaxCache.has(actor)) this.#cantripMaxCache.set(actor, new Map());
    const cache = this.#cantripMaxCache.get(actor);
    if (cache.has(classIdentifier)) return cache.get(classIdentifier);
    const max = this.#calculateMaxCantripsForClass(actor, classIdentifier);
    cache.set(classIdentifier, max);
    return max;
  }

  /**
   * Sync granted spells and missed level credits before a Spell Book opens.
   * @param {object} actor - The actor opening the spell book
   * @returns {Promise<void>}
   */
  static async handleSpellbookOpen(actor) {
    await syncGrantedSpellList(actor);
    if (!actor.isOwner) return;
    for (const classId of Object.keys(actor.spellcastingClasses ?? {})) await this.creditAllowance(actor, classId, SWAP_MODES.LEVEL_UP);
  }

  /**
   * The enforcement mode for an actor: its override flag, else the world setting.
   * @param {object} actor - The actor document
   * @returns {string} One of ENFORCEMENT_MODES
   */
  static getEnforcementMode(actor) {
    return actor.getFlag(MODULE.ID, FLAGS.PREPARATION_ENFORCEMENT) || game.settings.get(MODULE.ID, SETTINGS.PREPARATION_ENFORCEMENT);
  }

  /**
   * The swap carryover mode for an actor: its override flag, else the world setting.
   * @param {object} actor - The actor document
   * @returns {string} One of CARRYOVER_MODES
   */
  static getCarryover(actor) {
    return actor.getFlag(MODULE.ID, FLAGS.SWAP_CARRYOVER) || game.settings.get(MODULE.ID, SETTINGS.SWAP_CARRYOVER);
  }

  /**
   * Prepared keys currently saved for a class.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {string[]} Class spell keys
   */
  static getPreparedKeys(actor, classIdentifier) {
    const flag = actor.getFlag(MODULE.ID, FLAGS.PREPARED_SPELLS_BY_CLASS) || {};
    return Array.isArray(flag) ? [] : [...(flag[classIdentifier] ?? [])];
  }

  /**
   * Prepared spell UUIDs for a class.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {string[]} Spell UUIDs
   */
  static getPreparedUuids(actor, classIdentifier) {
    return this.getPreparedKeys(actor, classIdentifier).map((key) => parseClassSpellKey(key).spellUuid);
  }

  /**
   * The swap allowance for a class.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {{baseline: string[], spell: object, cantrip: object, spent: {spell: number, cantrip: number}, seen: object}} The allowance
   */
  static getAllowance(actor, classIdentifier) {
    const stored = actor.getFlag(MODULE.ID, FLAGS.PREP_ALLOWANCE)?.[classIdentifier];
    const seed = {
      baseline: this.getPreparedKeys(actor, classIdentifier),
      spell: {},
      cantrip: {},
      spent: { spell: 0, cantrip: 0 },
      seen: { level: actor.spellcastingClasses?.[classIdentifier]?.system?.levels ?? 0 }
    };
    return stored ? foundry.utils.mergeObject(seed, foundry.utils.deepClone(stored)) : seed;
  }

  /**
   * Total budget in one kind's buckets.
   * @param {object} bucket - Trigger -> remaining swaps (-1 = any)
   * @returns {number} Swaps available, Infinity while an "any" window is open
   */
  static budgetOf(bucket = {}) {
    let total = 0;
    for (const value of Object.values(bucket)) {
      if (value === -1) return Infinity;
      if (value > 0) total += value;
    }
    return total;
  }

  /**
   * Load spell metadata that evaluate needs.
   * @param {string[]|Set<string>} keysOrUuids - Class spell keys or spell UUIDs
   * @returns {Promise<void>}
   */
  static async primeSpellMeta(keysOrUuids) {
    const missing = [];
    for (const entry of keysOrUuids) {
      const uuid = this.#toUuid(entry);
      if (this.#spellMeta.has(uuid)) continue;
      const level = fromUuidSync(uuid, { strict: false })?.system?.level;
      if (level === undefined) missing.push(uuid);
    }
    await Promise.all(
      missing.map(async (uuid) => {
        const doc = await fromUuid(uuid).catch(() => null);
        if (doc) this.#spellMeta.set(uuid, this.#metaOf(doc));
      })
    );
  }

  /**
   * Level, school and identifier of a spell, read synchronously.
   * @param {string} uuid - Spell UUID
   * @returns {{level: number|undefined, school: string|undefined, identifier: string|undefined}} Spell metadata
   */
  static spellInfo(uuid) {
    const cached = this.#spellMeta.get(uuid);
    if (cached) return cached;
    return this.#metaOf(fromUuidSync(uuid, { strict: false }));
  }

  /**
   * Level, school and identifier of a spell document or index entry.
   * @param {object|null} doc - Spell document or index entry
   * @returns {{level: number|undefined, school: string|undefined, identifier: string|undefined}} Spell metadata
   */
  static #metaOf(doc) {
    return { level: doc?.system?.level, school: doc?.system?.school, identifier: doc?.system?.identifier || (doc?.name && dnd5e.utils.formatIdentifier(doc.name)) };
  }

  /**
   * Whether a spell counts as a cantrip or a leveled spell.
   * @param {string} keyOrUuid - Class spell key or spell UUID
   * @returns {'spell'|'cantrip'} The kind
   */
  static kindOf(keyOrUuid) {
    return this.spellInfo(this.#toUuid(keyOrUuid)).level === 0 ? 'cantrip' : 'spell';
  }

  /**
   * The spell UUID of a class spell key, or the UUID itself.
   * @param {string} keyOrUuid - Class spell key or spell UUID
   * @returns {string} Spell UUID
   */
  static #toUuid(keyOrUuid) {
    return keyOrUuid.split(':')[0].includes('.') ? keyOrUuid : parseClassSpellKey(keyOrUuid).spellUuid;
  }

  /**
   * Load what evaluate needs, then evaluate a proposed prepared set.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {string[]} proposedKeys - Class spell keys the player wants prepared
   * @param {object} [allowance] - From getAllowance; read from the actor when omitted
   * @returns {Promise<object>} The receipt, with the enforcement mode attached
   */
  static async review(actor, classIdentifier, proposedKeys, allowance = this.getAllowance(actor, classIdentifier)) {
    await this.primeSpellMeta([...proposedKeys, ...allowance.baseline]);
    const policy = await RuleSet.getPolicy(actor, classIdentifier);
    const receipt = this.evaluate(actor, classIdentifier, proposedKeys, { policy, allowance });
    receipt.mode = this.getEnforcementMode(actor);
    return receipt;
  }

  /**
   * Warn that a save was blocked, listing the rules it broke.
   * @param {object} receipt - The blocked receipt
   */
  static notifyBlocked(receipt) {
    const issues = receipt.violations.filter((v) => !v.warning).map((v) => this.describeViolation(v));
    ui.notifications.warn(_loc('SPELLBOOK.Referee.Blocked', { issues: issues.join('; ') }));
  }

  /**
   * Compare a proposed prepared set for one class against its baseline and policy.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {string[]|Set<string>} proposedKeys - Class spell keys the player wants prepared, newest picks last
   * @param {object} [options] - Evaluation inputs
   * @param {object|null} [options.policy] - From RuleSet.getPolicy; null when the class is not on the actor
   * @param {object} [options.allowance] - From getAllowance; read from the actor when omitted
   * @returns {{adds: string[], drops: string[], counts: object, caps: object, charge: object, due: object, budget: object, violations: Array<{key: string|null, code: string, data: object, warning: (boolean|undefined)}>, ok: boolean}} The receipt
   */
  static evaluate(actor, classIdentifier, proposedKeys, { policy = null, allowance } = {}) {
    allowance ??= this.getAllowance(actor, classIdentifier);
    const granted = this.#grantedUuids(actor, classIdentifier);
    const uuidOf = (key) => parseClassSpellKey(key).spellUuid;
    const kindOf = (key) => this.kindOf(key);
    const countable = (key) => !granted.has(uuidOf(key));
    const proposal = [...proposedKeys].filter(countable);
    const proposalSet = new Set(proposal);
    const baseline = new Set((allowance.baseline ?? []).filter(countable));
    const adds = proposal.filter((key) => !baseline.has(key));
    const drops = [...baseline].filter((key) => !proposalSet.has(key)).sort();
    const violations = [];
    const flag = (keys, code, data = {}) => {
      for (const key of keys) violations.push({ key, code, data });
    };
    const receipt = { adds, drops, counts: {}, caps: {}, charge: {}, due: {}, budget: {}, violations, ok: true };
    if (!policy) return receipt;
    for (const kind of KINDS) {
      const kindAdds = adds.filter((key) => kindOf(key) === kind);
      const kindDrops = drops.filter((key) => kindOf(key) === kind);
      const count = proposal.filter((key) => kindOf(key) === kind).length;
      const cap = kind === 'spell' ? policy.capSpells : policy.capCantrips;
      const charge = Math.min(kindAdds.length, kindDrops.length);
      const due = Math.max(0, charge - (allowance.spent?.[kind] ?? 0));
      const budget = this.budgetOf(allowance[kind]);
      receipt.counts[kind] = count;
      receipt.caps[kind] = cap;
      receipt.charge[kind] = charge;
      receipt.due[kind] = due;
      receipt.budget[kind] = budget;
      const overCap = cap > 0 && count > cap;
      const locked = budget === 0 && due > 0;
      const over = overCap && !locked ? Math.min(count - cap, kindAdds.length) : 0;
      const noSwap = locked ? kindAdds : due > budget ? kindAdds.slice(0, kindAdds.length - over).slice(-(due - budget)) : [];
      flag(noSwap, VIOLATIONS.NO_SWAP, { kind, budget, when: policy.triggers[kind].map((t) => t.mode) });
      if (overCap) {
        if (over) flag(kindAdds.slice(-over), VIOLATIONS.OVER_CAP, { kind, cap, count });
        else violations.push({ key: null, code: VIOLATIONS.OVER_CAP, data: { kind, cap, count }, warning: true });
      }
    }
    if (policy.school) {
      const offSchool = (key) => kindOf(key) === 'spell' && !policy.school.schools.includes(this.spellInfo(uuidOf(key)).school);
      const used = proposal.filter(offSchool).length;
      const over = used - policy.school.offSchoolAllowed;
      if (over > 0) flag(adds.filter(offSchool).slice(-over), VIOLATIONS.OFF_SCHOOL, { schools: policy.school.schools, allowed: policy.school.offSchoolAllowed, used });
    }
    if (policy.fixed.size)
      flag(
        drops.filter((key) => policy.fixed.has(this.spellInfo(uuidOf(key)).identifier)),
        VIOLATIONS.FIXED
      );
    receipt.ok = !violations.some((v) => !v.warning);
    return receipt;
  }

  /**
   * Credit a class's swap allowance from a trigger.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {string} trigger - SWAP_MODES.LEVEL_UP (also credits ASI), LONG_REST or SHORT_REST
   * @param {object} [options] - Credit options
   * @param {number} [options.level] - The class level now; read from the actor when omitted
   * @param {number} [options.previousLevel] - The level before a level change, for a class with no allowance yet
   * @param {string} [options.restId] - Unique id of the rest; a repeated id is not credited again
   * @returns {Promise<object|null>} The written allowance, or null when nothing changed
   */
  static creditAllowance(actor, classIdentifier, trigger, options = {}) {
    const key = `${actor.uuid}:${classIdentifier}`;
    const run = (this.#creditQueue.get(key) ?? Promise.resolve()).then(() => this.#creditAllowance(actor, classIdentifier, trigger, options));
    const tail = run.catch(() => {});
    this.#creditQueue.set(key, tail);
    tail.then(() => this.#creditQueue.get(key) === tail && this.#creditQueue.delete(key));
    return run;
  }

  /**
   * Apply one allowance credit. See creditAllowance.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {string} trigger - The credit trigger
   * @param {object} options - Credit options
   * @param {number} [options.level] - The class level now
   * @param {number} [options.previousLevel] - The level before a level change
   * @param {string} [options.restId] - Rest stamp
   * @returns {Promise<object|null>} The written allowance, or null when nothing changed
   * @private
   */
  static async #creditAllowance(actor, classIdentifier, trigger, { level, previousLevel, restId } = {}) {
    const policy = await RuleSet.getPolicy(actor, classIdentifier);
    if (!policy) return null;
    level ??= policy.level;
    const stored = actor.getFlag(MODULE.ID, FLAGS.PREP_ALLOWANCE)?.[classIdentifier];
    const allowance = this.getAllowance(actor, classIdentifier);
    if (!stored) allowance.seen.level = previousLevel ?? level;
    const expire = this.getCarryover(actor) === CARRYOVER_MODES.EXPIRE;
    const before = JSON.stringify(allowance);
    let credited = false;
    const credit = (kind, mode, count, times) => {
      if (times <= 0) return;
      const bucket = allowance[kind];
      const current = bucket[mode] ?? 0;
      bucket[mode] = count === 0 || current === -1 ? -1 : expire ? count : Math.max(0, current) + count * times;
      credited = true;
    };
    if (trigger === SWAP_MODES.LEVEL_UP) {
      const seen = Math.max(allowance.seen.level ?? level, allowance.seen.maxLevel ?? 0);
      allowance.seen.maxLevel = Math.max(seen, level);
      if (level > seen) {
        for (const kind of KINDS) {
          for (const t of policy.triggers[kind]) {
            const gained = (at) => at > seen && at <= level && at >= t.minLevel;
            if (t.mode === SWAP_MODES.LEVEL_UP) credit(kind, t.mode, t.count, Math.max(0, level - Math.max(seen, t.minLevel - 1)));
            if (t.mode === SWAP_MODES.ASI) credit(kind, t.mode, t.count, policy.asiLevels.filter(gained).length);
          }
        }
      } else if (level < seen) {
        for (const kind of KINDS) for (const mode of LEVEL_BUCKETS) if (allowance[kind][mode]) allowance[kind][mode] = 0;
        credited = true;
      }
      allowance.seen.level = level;
    } else if (trigger === SWAP_MODES.LONG_REST || trigger === SWAP_MODES.SHORT_REST) {
      const stamp = trigger === SWAP_MODES.LONG_REST ? 'longRest' : 'shortRest';
      if (restId === undefined || allowance.seen[stamp] === restId) return null;
      allowance.seen[stamp] = restId;
      for (const kind of KINDS) {
        for (const t of policy.triggers[kind]) {
          if (level < t.minLevel) continue;
          const refills = t.mode === SWAP_MODES.SHORT_REST || (t.mode === SWAP_MODES.LONG_REST && trigger === SWAP_MODES.LONG_REST);
          if (!refills) continue;
          allowance[kind][t.mode] = t.count || -1;
          credited = true;
        }
        if (trigger === SWAP_MODES.LONG_REST && expire) {
          for (const mode of LEVEL_BUCKETS) {
            if (!allowance[kind][mode]) continue;
            allowance[kind][mode] = 0;
            credited = true;
          }
        }
      }
      if (!credited) return null;
    }
    if (credited) {
      allowance.baseline = this.getPreparedKeys(actor, classIdentifier);
      allowance.spent = { spell: 0, cantrip: 0 };
    }
    if (stored && JSON.stringify(allowance) === before) return null;
    await actor.update({ [`flags.${MODULE.ID}.${FLAGS.PREP_ALLOWANCE}.${classIdentifier}`]: allowance });
    ATLAS.log(3, 'Swap allowance credited', { actorName: actor.name, classIdentifier, trigger, level, restId, allowance });
    return allowance;
  }

  /**
   * Build batch lookup data for efficient spell processing.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {object} Batch data with Maps for O(1) lookups
   */
  static prepareBatchData(actor, classIdentifier) {
    const preparedByClass = actor.getFlag(MODULE.ID, FLAGS.PREPARED_SPELLS_BY_CLASS) || {};
    const classPreparedSpells = preparedByClass[classIdentifier] || [];
    const ownedSpellsMap = new Map();
    const unassignedSpellsMap = new Map();
    for (const item of actor.itemTypes.spell) {
      const spellUuid = getCanonicalSpellUuid(item);
      const itemClassId = ClassManager.getSpellClassIdentifier(item);
      if (!ownedSpellsMap.has(spellUuid)) ownedSpellsMap.set(spellUuid, []);
      ownedSpellsMap.get(spellUuid).push({ item, classIdentifier: itemClassId, prepared: item.system.prepared, method: item.system.method });
      if (!itemClassId) unassignedSpellsMap.set(spellUuid, item);
    }
    const preparedByOtherClassMap = new Map();
    for (const [otherClass, preparedSpells] of Object.entries(preparedByClass)) {
      if (otherClass === classIdentifier) continue;
      for (const preparedKey of preparedSpells) {
        const parts = preparedKey.split(':');
        const spellUuid = parts.slice(1).join(':');
        preparedByOtherClassMap.set(spellUuid, otherClass);
      }
    }
    const cantripLimits = { max: this.getMaxCantrips(actor, classIdentifier), current: this.getCurrentCantripCount(actor, classIdentifier) };
    const cantripSettings = this.getSettings(actor, classIdentifier);
    return { preparedByClass, classPreparedSpells, ownedSpellsMap, unassignedSpellsMap, preparedByOtherClassMap, cantripLimits, cantripSettings };
  }

  /**
   * Get spell preparation status using pre-fetched batch data.
   * @param {object} _actor - The actor document (unused, kept for API consistency)
   * @param {object} spell - The spell to check
   * @param {string} classIdentifier - The class context
   * @param {object} batchData - Pre-fetched batch data from prepareBatchData()
   * @returns {object} { prepared, disabled, disabledReason }
   */
  static getSpellPreparationStatus(_actor, spell, classIdentifier, batchData) {
    if (!classIdentifier) classIdentifier = ClassManager.getSpellClassIdentifier(spell);
    const spellUuid = spell.compendiumUuid || spell.uuid;
    const spellKey = buildClassSpellKey(classIdentifier, spellUuid);
    return { prepared: batchData.classPreparedSpells.includes(spellKey), disabled: false, disabledReason: '' };
  }

  /**
   * Whether the save gate refuses a receipt.
   * @param {object} actor - The actor document
   * @param {object} receipt - Receipt from evaluate
   * @param {boolean} [override] - Save even when the referee objects
   * @returns {boolean} Whether the save is blocked
   */
  static isBlocked(actor, receipt, override = false) {
    if (receipt.ok || override) return false;
    const mode = this.getEnforcementMode(actor);
    return mode === ENFORCEMENT_MODES.BLOCK || (mode !== ENFORCEMENT_MODES.OFF && receipt.violations.some((v) => v.code === VIOLATIONS.FIXED));
  }

  /**
   * Save prepared spells for a specific class through the referee's gate.
   * In `block` mode an invalid proposal is refused unless `override` is set; otherwise items, the prepared flag and the
   * allowance debit are written together.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {object} classSpellData - Spell data keyed by classSpellKey
   * @param {object} [options] - Save options
   * @param {boolean} [options.override] - Save even when the referee objects (GM approval)
   * @param {boolean} [options.report] - Whisper the GM a report of violations and overrides; the Spell Book sends its own
   * @returns {Promise<{blocked: true, receipt: object}|{changes: {added: object[], removed: object[]}, receipt: object}>} The outcome
   */
  static async saveClassSpecificPreparedSpells(actor, classIdentifier, classSpellData, { override = false, report = true } = {}) {
    ATLAS.log(3, 'Saving class-specific prepared spells', { actorName: actor.name, classIdentifier, spellCount: Object.keys(classSpellData).length, override });
    const proposedKeys = Object.keys(classSpellData).filter((key) => classSpellData[key].isPrepared);
    const allowance = this.getAllowance(actor, classIdentifier);
    const receipt = await this.review(actor, classIdentifier, proposedKeys, allowance);
    if (this.isBlocked(actor, receipt, override)) {
      ATLAS.log(3, 'Preparation save blocked by the referee', { actorName: actor.name, classIdentifier, violations: receipt.violations });
      return { blocked: true, receipt };
    }
    receipt.override = override && !receipt.ok;
    const classes = ClassManager.detectSpellcastingClasses(actor);
    const defaultPrepMode = classes[classIdentifier]?.preparationMode || SPELL_MODE.SPELL;
    const changes = this.#computeChanges(classSpellData);
    const updates = await this.#buildSpellUpdates(actor, classIdentifier, classSpellData, defaultPrepMode);
    await this.#applyItemChanges(actor, updates.spellsToCreate, updates.spellsToUpdate, updates.spellIdsToRemove);
    await this.#updateFlags(actor, classIdentifier, updates.preparedSpellKeys, this.#debit(allowance, receipt));
    this.#cantripCountCache.delete(actor);
    ATLAS.log(3, 'Class-specific prepared spells saved', { actorName: actor.name, classIdentifier });
    if (report) await this.sendNotification({ actor, classChanges: { [classIdentifier]: this.reportEntry(actor, classIdentifier, changes, receipt) } });
    Hooks.callAll(HOOKS.PREPARATION_SAVED, { actor, classIdentifier, changes, receipt });
    return { changes, receipt };
  }

  /**
   * Spells no longer on a class's spell list; for a spellbook class, leveled spells no longer in its spellbook.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {string[]} uuids - Spell UUIDs to check
   * @returns {Promise<string[]>} The UUIDs that are off the list
   */
  static async staleUuids(actor, classIdentifier, uuids) {
    const policy = await RuleSet.getPolicy(actor, classIdentifier);
    if (!policy?.listUuids.size || !uuids.length) return [];
    await this.primeSpellMeta(uuids);
    return uuids.filter((uuid) => (policy.bookUuids && this.spellInfo(uuid).level > 0 ? !policy.bookUuids.has(uuid) : !policy.listUuids.has(uuid)));
  }

  /**
   * Save a list of spell UUIDs as a class's prepared set through the save gate.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {string[]} uuids - UUIDs to mark prepared; every other prepared spell of the class is released
   * @param {object} [options] - Options passed to saveClassSpecificPreparedSpells
   * @returns {Promise<object>} `{blocked, receipt}` or `{changes, receipt}`
   */
  static async savePreparedUuids(actor, classIdentifier, uuids, options = {}) {
    const current = new Set(this.getPreparedUuids(actor, classIdentifier));
    for (const item of actor.itemTypes.spell) {
      if (item.system.prepared !== 1 || item.system.method === SPELL_MODE.RITUAL || !this.#isCountable(item)) continue;
      if (ClassManager.getSpellClassIdentifier(item) === classIdentifier) current.add(getCanonicalSpellUuid(item));
    }
    const target = new Set(uuids);
    const candidates = new Set();
    if (RuleSet.getClassRules(actor, classIdentifier).ritualCasting === RITUAL_CASTING_MODES.ALWAYS) {
      const policy = await RuleSet.getPolicy(actor, classIdentifier);
      for (const uuid of policy?.bookUuids ?? policy?.listUuids ?? []) candidates.add(uuid);
    }
    const classSpellData = {};
    const all = [...new Set([...current, ...target, ...candidates])];
    const spells = await Promise.all(all.map((uuid) => fromUuid(uuid)));
    for (const [i, uuid] of all.entries()) {
      const spell = spells[i];
      if (!spell) continue;
      if (!current.has(uuid) && !target.has(uuid) && !spell.system?.properties?.has?.('ritual')) continue;
      classSpellData[buildClassSpellKey(classIdentifier, uuid)] = {
        uuid,
        isPrepared: target.has(uuid),
        wasPrepared: current.has(uuid),
        spellLevel: spell.system?.level ?? 0,
        name: spell.name || '',
        isRitual: spell.system?.properties?.has?.('ritual') ?? false
      };
    }
    return this.saveClassSpecificPreparedSpells(actor, classIdentifier, classSpellData, options);
  }

  /**
   * Describe a swap budget for one kind, or null when there is none.
   * @param {number} budget - Budget from budgetOf
   * @param {'Spells'|'Cantrips'} kind - Lang key suffix
   * @returns {string|null} Budget text
   */
  static describeBudget(budget, kind) {
    if (!budget) return null;
    if (budget === Infinity) return _loc(`SPELLBOOK.Referee.Budget.Any${kind}`);
    return _loc(`SPELLBOOK.Referee.Budget.${kind}.${game.i18n.pluralRules.select(budget)}`, { count: budget });
  }

  /**
   * Localized reason for a referee violation.
   * @param {{code: string, data: object}} violation - The violation
   * @returns {string} Reason text
   */
  static describeViolation({ code, data = {} }) {
    const schools = (data.schools ?? []).map((s) => _loc(CONFIG.DND5E.spellSchools[s]?.label ?? s)).join('/');
    if (code === VIOLATIONS.NO_SWAP && !data.when?.length) return _loc('SPELLBOOK.Referee.Violation.NO_SWAP_NEVER');
    const when = game.i18n.getListFormatter({ type: 'disjunction' }).format((data.when ?? []).map((mode) => _loc(`SPELLBOOK.Referee.SwapWhen.${mode}`)));
    return _loc(`SPELLBOOK.Referee.Violation.${code}`, { ...data, schools, when, max: data.max ?? data.cap ?? data.maxLevel ?? 0 });
  }

  /**
   * Send GM notification with spell/cantrip changes and referee violations.
   * @param {object} notificationData - Report data
   * @param {object} notificationData.actor - The actor whose spells changed
   * @param {object} notificationData.classChanges - Entries from reportEntry, keyed by class id
   */
  static async sendNotification({ actor, classChanges }) {
    const toRow = (added) => (s) => ({ added, name: s.name, link: s.uuid ? `@UUID[${s.uuid}]{${s.name}}` : s.name, level: s.level ?? 0 });
    const byName = (a, b) => (a.level ?? 0) - (b.level ?? 0) || (a.name || '').localeCompare(b.name || '', game.i18n.lang);
    const processedClassChanges = Object.values(classChanges)
      .map((data) => {
        const rows = [...(data.changes?.added ?? []).map(toRow(true)), ...(data.changes?.removed ?? []).map(toRow(false))].sort(byName);
        const violations = (data.receipt?.violations ?? []).map((v) => {
          const uuid = v.key ? parseClassSpellKey(v.key).spellUuid : null;
          const name = uuid ? (fromUuidSync(uuid, { strict: false })?.name ?? uuid) : '';
          return { spell: uuid ? `@UUID[${uuid}]{${name}}` : '', reason: this.describeViolation(v), warning: !!v.warning };
        });
        const hasRows = rows.length > 0;
        const override = !!data.receipt?.override;
        const hasChanges = hasRows || violations.length > 0 || override;
        return { className: data.className, rows, hasRows, violations, override, hasChanges };
      })
      .filter((c) => c.hasChanges);
    if (processedClassChanges.length === 0) return;
    const content = await renderTemplate(TEMPLATES.COMPONENTS.CANTRIP_NOTIFICATION, {
      subtitle: processedClassChanges.map((c) => c.className).join(' · '),
      multiple: processedClassChanges.length > 1,
      classChanges: processedClassChanges
    });
    await ChatMessage.create({
      content,
      speaker: ChatMessage.getSpeaker({ actor }),
      whisper: game.users.filter((u) => u.isGM).map((u) => u.id),
      flags: { [MODULE.ID]: { [FLAGS.MESSAGE_TYPE]: MESSAGE_TYPES.UPDATE_REPORT } }
    });
  }

  /**
   * Build one class's entry for the GM report: the change rows when Report Changes is on, the rule issues when enforcement is on.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {object} changes - Added and removed spells from the save
   * @param {object} receipt - The referee receipt
   * @returns {object} The class entry for sendNotification
   */
  static reportEntry(actor, classIdentifier, changes, receipt) {
    const broadcast = this.getSettings(actor, classIdentifier).notifyGm;
    const enforced = receipt.mode !== ENFORCEMENT_MODES.OFF;
    return { className: actor.spellcastingClasses?.[classIdentifier]?.name ?? classIdentifier, changes: broadcast ? changes : null, receipt: enforced ? receipt : null };
  }

  /**
   * Spend a receipt's due swaps from the allowance.
   * Adds that filled empty slots join the baseline.
   * @param {object} allowance - The allowance from getAllowance (mutated)
   * @param {object} receipt - The evaluate receipt
   * @returns {object} The debited allowance
   * @private
   */
  static #debit(allowance, receipt) {
    for (const kind of KINDS) {
      let due = receipt.due?.[kind] ?? 0;
      for (const mode of DEBIT_ORDER) {
        if (due <= 0) break;
        const value = allowance[kind][mode];
        if (value === -1) {
          allowance[kind][mode] = 0;
          due = 0;
        } else if (value > 0) {
          const take = Math.min(value, due);
          allowance[kind][mode] = value - take;
          due -= take;
        }
      }
      allowance.spent[kind] = Math.max(allowance.spent[kind] ?? 0, receipt.charge?.[kind] ?? 0);
      const kindAdds = receipt.adds.filter((key) => this.kindOf(key) === kind);
      const growth = kindAdds.length - (receipt.charge?.[kind] ?? 0);
      if (growth > 0) allowance.baseline = [...allowance.baseline, ...kindAdds.slice(0, growth)];
    }
    return allowance;
  }

  /**
   * Canonical UUIDs of the actor's spells outside the cap for a class.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {Set<string>} Canonical spell UUIDs
   * @private
   */
  static #grantedUuids(actor, classIdentifier) {
    const granted = new Set();
    for (const item of actor.itemTypes.spell) {
      if (this.#isCountable(item)) continue;
      const itemClass = ClassManager.getSpellClassIdentifier(item);
      if (itemClass && itemClass !== classIdentifier) continue;
      granted.add(getCanonicalSpellUuid(item));
    }
    return granted;
  }

  /**
   * Whether an owned spell counts against a preparation cap.
   * @param {object} item - The spell item
   * @returns {boolean} False for always-prepared, granted, innate and at-will spells
   * @private
   */
  static #isCountable(item) {
    return item.system.prepared !== 2 && !item.flags?.dnd5e?.cachedFor && ![SPELL_MODE.INNATE, SPELL_MODE.AT_WILL].includes(item.system.method);
  }

  /**
   * Whether an owned spell is a copy of a spell UUID, matched the same way the Spell Book renders it.
   * @param {object} item - The spell item
   * @param {string} uuid - Spell UUID
   * @returns {boolean} True when the item is a copy of the spell
   * @private
   */
  static #isCopyOf(item, uuid) {
    return item.uuid === uuid || getCanonicalSpellUuid(item) === uuid;
  }

  /**
   * Compute prepared-spell changes from spell data.
   * @param {object} classSpellData - Spell data keyed by classSpellKey
   * @returns {{added: object[], removed: object[]}} Added/removed spell descriptors ({ uuid, name, level })
   * @private
   */
  static #computeChanges(classSpellData) {
    const added = [];
    const removed = [];
    for (const { isPrepared, wasPrepared, spellLevel, name, uuid } of Object.values(classSpellData)) {
      if (isPrepared === wasPrepared) continue;
      (isPrepared ? added : removed).push({ uuid, name, level: spellLevel });
    }
    return { added, removed };
  }

  /**
   * Build arrays of spells to create, update, and remove.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {object} classSpellData - Spell data keyed by classSpellKey
   * @param {string} defaultPrepMode - Default preparation mode for this class
   * @returns {Promise<object>} { spellsToCreate, spellsToUpdate, spellIdsToRemove, preparedSpellKeys }
   * @private
   */
  static async #buildSpellUpdates(actor, classIdentifier, classSpellData, defaultPrepMode) {
    const spellsToCreate = [];
    const spellsToUpdate = [];
    const spellIdsToRemove = [];
    const preparedSpellKeys = [];
    const classRules = RuleSet.getClassRules(actor, classIdentifier);
    const ritualCasting = classRules.ritualCasting || RITUAL_CASTING_MODES.NONE;
    const granted = this.#grantedUuids(actor, classIdentifier);
    for (const [classSpellKey, spellInfo] of Object.entries(classSpellData)) {
      const { uuid, isPrepared, wasPrepared, spellLevel, preparationMode, isRitual } = spellInfo;
      const actualPrepMode = spellLevel > 0 ? preparationMode || defaultPrepMode : SPELL_MODE.SPELL;
      if (isPrepared && granted.has(uuid)) continue;
      if (isPrepared) {
        preparedSpellKeys.push(classSpellKey);
        await this.#ensureSpellOnActor(actor, uuid, classIdentifier, actualPrepMode, spellsToCreate, spellsToUpdate);
        if (isRitual && (ritualCasting === RITUAL_CASTING_MODES.ALWAYS || ritualCasting === RITUAL_CASTING_MODES.PREPARED)) {
          await this.#ensureRitualSpellOnActor(actor, uuid, classIdentifier, spellsToCreate);
        }
      } else if (wasPrepared) {
        await this.#handleUnpreparingSpell(actor, uuid, classIdentifier, spellIdsToRemove);
        if (isRitual && ritualCasting === RITUAL_CASTING_MODES.ALWAYS) {
          await this.#ensureRitualSpellOnActor(actor, uuid, classIdentifier, spellsToCreate);
        } else if (isRitual && ritualCasting !== RITUAL_CASTING_MODES.ALWAYS) {
          // Remove ritual copy when unpreparing and mode isn't 'always'
          const ritualCopy = actor.itemTypes.spell.find((s) => this.#isCopyOf(s, uuid) && ClassManager.getSpellClassIdentifier(s) === classIdentifier && s.system?.method === SPELL_MODE.RITUAL);
          if (ritualCopy) spellIdsToRemove.push(ritualCopy.id);
        }
      } else if (isRitual && ritualCasting === RITUAL_CASTING_MODES.ALWAYS) {
        await this.#ensureRitualSpellOnActor(actor, uuid, classIdentifier, spellsToCreate);
      }
    }
    return { spellsToCreate, spellsToUpdate, spellIdsToRemove, preparedSpellKeys };
  }

  /**
   * Apply batched embedded document changes.
   * @param {object} actor - The actor document
   * @param {object[]} spellsToCreate - Item data arrays for creation
   * @param {object[]} spellsToUpdate - Update data arrays
   * @param {string[]} spellIdsToRemove - Item IDs to delete
   * @private
   */
  static async #applyItemChanges(actor, spellsToCreate, spellsToUpdate, spellIdsToRemove) {
    if (spellsToCreate.length > 0) await actor.createEmbeddedDocuments('Item', spellsToCreate);
    if (spellsToUpdate.length > 0) await actor.updateEmbeddedDocuments('Item', spellsToUpdate);
    if (spellIdsToRemove.length > 0) await actor.deleteEmbeddedDocuments('Item', spellIdsToRemove);
  }

  /**
   * Write the prepared keys and the debited allowance in one actor update.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {string[]} preparedSpellKeys - Keys of prepared spells
   * @param {object} allowance - The debited allowance
   * @private
   */
  static async #updateFlags(actor, classIdentifier, preparedSpellKeys, allowance) {
    const preparedByClass = actor.getFlag(MODULE.ID, FLAGS.PREPARED_SPELLS_BY_CLASS) || {};
    const sanitized = Array.isArray(preparedByClass) ? {} : foundry.utils.deepClone(preparedByClass);
    sanitized[classIdentifier] = preparedSpellKeys;
    await actor.update({
      [`flags.${MODULE.ID}.${FLAGS.PREPARED_SPELLS_BY_CLASS}`]: sanitized,
      [`flags.${MODULE.ID}.${FLAGS.PREP_ALLOWANCE}.${classIdentifier}`]: allowance
    });
    await this.#cleanupUnpreparedSpells(actor);
  }

  /**
   * Ensure a spell exists on the actor with proper class attribution.
   * @param {object} actor - The actor document
   * @param {string} uuid - Spell UUID
   * @param {string} classIdentifier - Owning class identifier
   * @param {string} preparationMode - Preparation mode for this class
   * @param {object[]} spellsToCreate - Array to add creation data to
   * @param {object[]} spellsToUpdate - Array to add update data to
   * @private
   */
  static async #ensureSpellOnActor(actor, uuid, classIdentifier, preparationMode, spellsToCreate, spellsToUpdate) {
    const sourceItem = buildClassSourceItem(classIdentifier);
    const allMatchingSpells = actor.itemTypes.spell.filter((s) => this.#isCopyOf(s, uuid));
    const matchingSpells = allMatchingSpells.filter((i) => {
      const spellClassId = ClassManager.getSpellClassIdentifier(i);
      if (spellClassId && spellClassId !== classIdentifier) return false;
      return this.#isCountable(i);
    });
    const existingPrepared = matchingSpells.find((s) => s.system.method !== SPELL_MODE.RITUAL && s.system.prepared === 1);
    if (existingPrepared) {
      if (existingPrepared.system.method !== preparationMode || existingPrepared.system.prepared !== 1 || existingPrepared.system.sourceItem !== sourceItem) {
        const updateData = { _id: existingPrepared.id, 'system.method': preparationMode, 'system.prepared': 1 };
        if (existingPrepared.system.sourceItem !== sourceItem) updateData['system.sourceItem'] = sourceItem;
        spellsToUpdate.push(updateData);
      }
      return;
    }
    const existingRitual = matchingSpells.find((s) => s.system.method === SPELL_MODE.RITUAL);
    const classRules = RuleSet.getClassRules(actor, classIdentifier);
    if (existingRitual && classRules.ritualCasting === RITUAL_CASTING_MODES.ALWAYS) {
      const sourceSpell = await fromUuid(uuid);
      if (sourceSpell) {
        const newSpellData = await game.items.fromCompendium(sourceSpell);
        newSpellData.system.method = preparationMode;
        newSpellData.system.prepared = 1;
        newSpellData.system.sourceItem = sourceItem;
        spellsToCreate.push(newSpellData);
      }
      return;
    }
    const unassigned = matchingSpells.find((s) => !ClassManager.getSpellClassIdentifier(s));
    const existingSpell = unassigned || matchingSpells[0];
    if (existingSpell) {
      const updateData = { _id: existingSpell.id, 'system.method': preparationMode, 'system.prepared': 1 };
      if (existingSpell.system.sourceItem !== sourceItem) updateData['system.sourceItem'] = sourceItem;
      spellsToUpdate.push(updateData);
      return;
    }
    const sourceSpell = await fromUuid(uuid);
    if (sourceSpell) {
      const newSpellData = await game.items.fromCompendium(sourceSpell);
      newSpellData.system.method = preparationMode;
      newSpellData.system.prepared = 1;
      newSpellData.system.sourceItem = sourceItem;
      spellsToCreate.push(newSpellData);
    } else {
      ATLAS.log(2, 'Could not find source spell', { actorName: actor.name, uuid, classIdentifier });
    }
  }

  /**
   * Ensure a ritual copy of a spell exists on the actor.
   * @param {object} actor - The actor document
   * @param {string} uuid - Spell UUID
   * @param {string} classIdentifier - Owning class identifier
   * @param {object[]} spellsToCreate - Array to add creation data to
   * @private
   */
  static async #ensureRitualSpellOnActor(actor, uuid, classIdentifier, spellsToCreate) {
    ATLAS.log(3, 'Ensuring ritual spell on actor', { actorName: actor.name, uuid, classIdentifier });
    const existingRitual = actor.itemTypes.spell.find((s) => this.#isCopyOf(s, uuid) && ClassManager.getSpellClassIdentifier(s) === classIdentifier && s.system?.method === SPELL_MODE.RITUAL);
    if (existingRitual) return;
    const sourceSpell = await fromUuid(uuid);
    if (sourceSpell) {
      const newSpellData = await game.items.fromCompendium(sourceSpell);
      newSpellData.system.method = SPELL_MODE.RITUAL;
      newSpellData.system.prepared = 0;
      newSpellData.system.sourceItem = buildClassSourceItem(classIdentifier);
      newSpellData.flags[MODULE.ID] = newSpellData.flags[MODULE.ID] || {};
      newSpellData.flags[MODULE.ID].isModuleRitual = true;
      spellsToCreate.push(newSpellData);
    } else {
      ATLAS.log(2, 'Could not find source spell for ritual', { actorName: actor.name, uuid, classIdentifier });
    }
  }

  /**
   * Handle unpreparing a spell: remove every prepared copy of it for the class, keeping a ritual copy when the class casts rituals.
   * @param {object} actor - The actor document
   * @param {string} uuid - Spell UUID
   * @param {string} classIdentifier - Owning class identifier
   * @param {string[]} spellIdsToRemove - Array to add removal IDs to
   * @private
   */
  static async #handleUnpreparingSpell(actor, uuid, classIdentifier, spellIdsToRemove) {
    const preparedByClass = actor.getFlag(MODULE.ID, FLAGS.PREPARED_SPELLS_BY_CLASS) || {};
    const claimedElsewhere = Object.entries(preparedByClass).some(([id, keys]) => id !== classIdentifier && keys?.includes(buildClassSpellKey(id, uuid)));
    const preparedCopies = actor.itemTypes.spell.filter((s) => {
      if (s.system.prepared !== 1 || !this.#isCopyOf(s, uuid) || !this.#isCountable(s)) return false;
      const owner = ClassManager.getSpellClassIdentifier(s);
      return owner ? owner === classIdentifier : !claimedElsewhere;
    });
    const regular = preparedCopies.filter((s) => s.system.method !== SPELL_MODE.RITUAL);
    if (regular.length) {
      spellIdsToRemove.push(...regular.map((s) => s.id));
      return;
    }
    const ritualCopy = preparedCopies[0];
    if (!ritualCopy) return;
    const ritualEnabled = RuleSet.getClassRules(actor, classIdentifier).ritualCasting === RITUAL_CASTING_MODES.ALWAYS;
    if (ritualEnabled && this.#isRitualSpell(ritualCopy) && ritualCopy.system.level > 0) return;
    spellIdsToRemove.push(ritualCopy.id);
  }

  /**
   * Auto-delete unprepared spells if setting is enabled.
   * @param {object} actor - The actor document
   * @private
   */
  static async #cleanupUnpreparedSpells(actor) {
    if (!game.settings.get(MODULE.ID, SETTINGS.AUTO_DELETE_UNPREPARED_SPELLS)) return;
    const unprepared = actor.itemTypes.spell.filter((s) => s.system.method === SPELL_MODE.SPELL && s.system.prepared === 0 && !s.flags?.dnd5e?.cachedFor);
    if (unprepared.length > 0)
      await actor.deleteEmbeddedDocuments(
        'Item',
        unprepared.map((s) => s.id)
      );
  }

  /**
   * Calculate max cantrips for a class from scale values and rules.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {number} Maximum cantrips
   * @private
   */
  static #calculateMaxCantripsForClass(actor, classIdentifier) {
    const cantripScaleKeys = game.settings
      .get(MODULE.ID, SETTINGS.CANTRIP_SCALE_VALUES)
      .split(',')
      .map((v) => v.trim())
      .filter((v) => v.length > 0);
    let baseCantrips = 0;
    const scaleValues = this.#getScaleValuesForClass(actor, classIdentifier);
    if (scaleValues) {
      for (const key of cantripScaleKeys) {
        const entry = scaleValues[key];
        const cantripValue = Number(entry?.value ?? entry);
        if (Number.isFinite(cantripValue)) {
          baseCantrips = cantripValue;
          break;
        }
      }
    }
    if (baseCantrips === 0) return 0;
    if (RuleSet.getClassRule(actor, classIdentifier, CLASS_RULE_NAMES.SHOW_CANTRIPS, true) === false) return 0;
    const bonus = RuleSet.getClassRule(actor, classIdentifier, CLASS_RULE_NAMES.CANTRIP_PREPARATION_BONUS, 0);
    return Math.max(0, baseCantrips + bonus);
  }

  /**
   * A class or subclass scale value, such as `spells-known`.
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @param {string} key - Scale value identifier
   * @returns {number} The scale value, or 0
   */
  static getScaleValue(actor, classIdentifier, key) {
    return Number(this.#getScaleValuesForClass(actor, classIdentifier)?.[key]?.value) || 0;
  }

  /**
   * Get merged scale values for a class (class + subclass).
   * @param {object} actor - The actor document
   * @param {string} classIdentifier - The class identifier
   * @returns {object|null} Merged scale values or null
   * @private
   */
  static #getScaleValuesForClass(actor, classIdentifier) {
    const spellcastingData = actor.spellcastingClasses?.[classIdentifier];
    if (!spellcastingData) return null;
    let merged = {};
    const classItem = actor.items.get(spellcastingData.id);
    if (classItem?.scaleValues) merged = { ...merged, ...classItem.scaleValues };
    if (spellcastingData._classLink?.scaleValues) merged = { ...merged, ...spellcastingData._classLink.scaleValues };
    if (spellcastingData.scaleValues) merged = { ...merged, ...spellcastingData.scaleValues };
    const linkIdentifier = spellcastingData._classLink?.identifier;
    if (linkIdentifier && actor.system?.scale?.[linkIdentifier]) merged = { ...merged, ...actor.system.scale[linkIdentifier] };
    if (actor.system?.scale?.[classIdentifier]) merged = { ...merged, ...actor.system.scale[classIdentifier] };
    return Object.keys(merged).length > 0 ? merged : null;
  }

  /**
   * @param {object} spell - The spell item
   * @returns {boolean} Whether spell has ritual property
   * @private
   */
  static #isRitualSpell(spell) {
    if (spell.system?.properties instanceof Set) return spell.system.properties.has('ritual');
    if (Array.isArray(spell.system?.properties)) return spell.system.properties.includes('ritual');
    return spell.system?.components?.ritual || false;
  }
}
