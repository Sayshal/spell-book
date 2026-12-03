import { FLAGS, MODULE, TEMPLATES, WIZARD_SPELL_SOURCE } from '../constants.mjs';
import { buildClassSpellKey, parseClassSpellKey } from '../data/class-spell-key.mjs';
import { LEVEL_BUCKETS, RuleSet, SpellDataManager, SpellManager, WizardBook } from '../managers/_module.mjs';
import { buildPlayerMetadata, createSpellIconLink, getEnabledPlayerElements } from '../ui/_module.mjs';
import { SpellBook } from './player-spell-book.mjs';

const { ApplicationV2, HandlebarsApplicationMixin, DialogV2 } = foundry.applications.api;

/** Guided checklist that turns level up or rest allowances for every class into picks, then saves through the referee. */
export class LevelUpAssist extends HandlebarsApplicationMixin(ApplicationV2) {
  /** @override */
  static DEFAULT_OPTIONS = {
    classes: ['spell-book', 'level-up-assist'],
    position: { width: 560, height: 640 },
    window: { icon: 'fas fa-wand-sparkles', resizable: true },
    actions: {
      pick: LevelUpAssist.#onPick,
      next: LevelUpAssist.#onNext,
      back: LevelUpAssist.#onBack,
      selectClass: LevelUpAssist.#onSelectClass,
      fix: LevelUpAssist.#onFix,
      toggleLevel: LevelUpAssist.#onToggleLevel,
      confirm: LevelUpAssist.#onConfirm,
      openBook: LevelUpAssist.#onOpenBook
    }
  };

  /** @override */
  static PARTS = { body: { template: TEMPLATES.APPS.LEVEL_UP_ASSIST, scrollable: ['.assist-body'] } };

  /** @type {Map<string, string>} Requested classes and their mode, in order */
  #requested = new Map();

  /** @type {Map<string, object>} Per-class state `{classId, name, img, mode, policy, current, spells, steps, picks}` */
  #classes = new Map();

  /** @type {{classId: string, stepId: string}|null|undefined} Active step; null is the review, undefined before setup */
  #cursor = undefined;

  /** @type {string|null} Class of the last step shown */
  #viewed = null;

  /** @type {string|null} Class shown on the review */
  #reviewClass = null;

  /** @type {string} Search text for the step lists */
  #query = '';

  /** @type {Set<string>} Collapsed list sections */
  #collapsed = new Set();

  /** @type {Array<Array>} Registered hook names and ids */
  #hooks = [];

  /** Re-render after the actor or its items change; rebuild classes that had no spell list. */
  #refresh = foundry.utils.debounce(() => {
    if (!this.rendered) return;
    const stale = [...this.#classes].filter(([, state]) => state.noList).map(([classId]) => classId);
    for (const classId of stale) this.#classes.delete(classId);
    if (stale.length || this.#cursor === null) this.render();
  }, 100);

  /**
   * @param {object} options - Application options
   * @param {object} options.actor - The actor
   * @param {string[]} [options.classIds] - Class identifiers
   * @param {string} [options.classId] - A single class identifier
   * @param {'levelUp'|'rest'} [options.mode] - Level up checklist, or the rest swap step only
   */
  constructor({ actor, classIds, classId, mode = 'levelUp', ...options } = {}) {
    super({ id: `spellbook-assist-${actor.id}`, ...options });
    this.actor = actor;
    for (const id of classIds ?? [classId]) this.#requested.set(id, mode);
  }

  /** @override */
  get title() {
    const mode = [...this.#requested.values()].every((m) => m === 'rest') ? 'rest' : 'levelUp';
    const className = [...this.#requested.keys()].map((id) => this.actor.spellcastingClasses?.[id]?.name ?? id).join(' / ');
    return _loc(`SPELLBOOK.Assist.Title.${mode}`, { className });
  }

  /**
   * Open the actor's Assist, or add classes to the one already open.
   * @param {object} actor - The actor
   * @param {string[]} classIds - Class identifiers; classes with nothing to do are hidden
   * @param {'levelUp'|'rest'} [mode] - Level up checklist, or the rest swap step only
   * @returns {LevelUpAssist} The Assist
   */
  static open(actor, classIds, mode = 'levelUp') {
    const open = foundry.applications.instances.get(`spellbook-assist-${actor.id}`);
    if (open) {
      open.addClasses(classIds, mode);
      return open;
    }
    const app = new LevelUpAssist({ actor, classIds, mode });
    app.render({ force: true });
    return app;
  }

  /**
   * Add classes to this Assist, keeping the picks of classes already in it.
   * @param {string[]} classIds - Class identifiers
   * @param {'levelUp'|'rest'} [mode] - Mode for the added classes
   */
  addClasses(classIds, mode = 'levelUp') {
    for (const id of classIds) if (!this.#requested.has(id)) this.#requested.set(id, mode);
    this.render({ force: true, window: { title: this.title } });
  }

  /**
   * Work left for a class: open cantrip and spell slots, free spellbook copies and level-up swaps.
   * @param {object} actor - The actor
   * @param {string} classId - The class identifier
   * @param {object} [policy] - Referee policy; read when omitted
   * @returns {Promise<{book: number, cantrip: number, spell: number, swap: number, total: number}>} Counts per step
   */
  static async todo(actor, classId, policy) {
    policy ??= await RuleSet.getPolicy(actor, classId);
    const none = { book: 0, cantrip: 0, spell: 0, swap: 0, total: 0 };
    if (!policy) return none;
    const allowance = SpellManager.getAllowance(actor, classId);
    const keys = SpellManager.getPreparedKeys(actor, classId);
    await SpellManager.primeSpellMeta(keys);
    const { counts, caps } = SpellManager.evaluate(actor, classId, keys, { policy, allowance });
    const levelSwaps = (kind) => SpellManager.budgetOf(Object.fromEntries(LEVEL_BUCKETS.map((b) => [b, allowance[kind]?.[b] ?? 0])));
    const swaps = levelSwaps('spell') + levelSwaps('cantrip');
    const result = {
      book: policy.isWizard ? await WizardBook.getRemainingFreeSpells(actor, classId) : 0,
      cantrip: Math.max(0, caps.cantrip - counts.cantrip),
      spell: caps.spell > 0 ? Math.max(0, caps.spell - counts.spell) : 0,
      swap: Number.isFinite(swaps) ? swaps : 1
    };
    result.total = result.book + result.cantrip + result.spell + result.swap;
    return result;
  }

  /**
   * Counted swaps available after a rest.
   * @param {object} actor - The actor
   * @param {string} classId - The class identifier
   * @returns {number} Swaps the rest Assist offers
   */
  static restSwaps(actor, classId) {
    const allowance = SpellManager.getAllowance(actor, classId);
    const budgets = ['spell', 'cantrip'].map((kind) => SpellManager.budgetOf(allowance[kind]));
    return budgets.reduce((sum, budget) => sum + (Number.isFinite(budget) ? budget : 0), 0);
  }

  /**
   * Ask once whether to open the Assist after a level up, listing every class with work.
   * @param {object} actor - The actor
   * @param {string[]} [classIds] - Classes to offer; every spellcasting class when omitted
   */
  static async prompt(actor, classIds = Object.keys(actor.spellcastingClasses ?? {})) {
    const plural = (n) => game.i18n.pluralRules.select(n);
    const lines = [];
    const pending = [];
    for (const classId of classIds) {
      const todo = await LevelUpAssist.todo(actor, classId);
      if (!todo.total) continue;
      pending.push(classId);
      const classItem = actor.spellcastingClasses[classId];
      const items = [];
      if (todo.cantrip) items.push(_loc('SPELLBOOK.Assist.Prompt.New', { item: _loc(`SPELLBOOK.Assist.Count.Cantrip.${plural(todo.cantrip)}`, { count: todo.cantrip }) }));
      if (todo.book) items.push(_loc('SPELLBOOK.Assist.Prompt.New', { item: _loc(`SPELLBOOK.Assist.Count.Learn.${plural(todo.book)}`, { count: todo.book }) }));
      if (todo.spell) items.push(_loc('SPELLBOOK.Assist.Prompt.New', { item: _loc(`SPELLBOOK.Assist.Count.Prepare.${plural(todo.spell)}`, { count: todo.spell }) }));
      if (todo.swap) items.push(_loc(`SPELLBOOK.Assist.Prompt.Swap.${plural(todo.swap)}`, { count: todo.swap }));
      const heading = _loc('SPELLBOOK.Assist.Prompt.Level', { name: actor.name, level: classItem.system.levels, className: classItem.name });
      lines.push(`<p>${heading}</p><ul>${items.map((item) => `<li>${item}</li>`).join('')}</ul>`);
    }
    if (!pending.length) return;
    const choice = await DialogV2.wait({
      classes: ['spell-book', 'assist-prompt'],
      window: { icon: 'fas fa-wand-sparkles', title: 'SPELLBOOK.Assist.Prompt.Title' },
      content: lines.join(''),
      buttons: [
        { icon: 'fas fa-check', label: 'SPELLBOOK.Assist.Prompt.Choose', action: 'choose', default: true },
        { icon: 'fas fa-clock', label: 'SPELLBOOK.Assist.Prompt.Later', action: 'later' }
      ],
      rejectClose: false
    });
    if (choice === 'choose') LevelUpAssist.open(actor, pending);
  }

  /**
   * Build steps and candidates for one class.
   * @param {string} classId - The class identifier
   * @param {'levelUp'|'rest'} mode - Level up checklist, or the rest swap step only
   * @returns {Promise<object>} Class state
   */
  async #setupClass(classId, mode) {
    const classItem = this.actor.spellcastingClasses?.[classId];
    const state = { classId, mode, name: classItem?.name ?? classId, img: classItem?.img, steps: [], spells: new Map(), current: [] };
    state.picks = { book: [], cantrip: [], spell: [], swapOut: [], swapIn: [] };
    state.policy = await RuleSet.getPolicy(this.actor, classId);
    if (!state.policy) return state;
    state.current = SpellManager.getPreparedUuids(this.actor, classId);
    await SpellManager.primeSpellMeta(state.current);
    const todo = await LevelUpAssist.todo(this.actor, classId, state.policy);
    const swapCount = mode === 'rest' ? LevelUpAssist.restSwaps(this.actor, classId) : todo.swap;
    const steps = mode === 'rest' ? [] : ['book', 'cantrip', 'spell'].map((id) => ({ id, count: todo[id] }));
    steps.push({ id: 'swap', count: swapCount });
    state.steps = steps.filter((step) => step.count > 0);
    if (!state.steps.length) return state;
    state.noList = !state.policy.listUuids.size;
    const preparable = await SpellDataManager.getPreparableSpellsForClass(this.actor, classId);
    const learnable = todo.book ? await SpellDataManager.getLearnableSpellsForClass(this.actor, classId) : [];
    for (const spell of [...preparable, ...learnable]) {
      if (spell.system.level > state.policy.maxLevel) continue;
      state.spells.set(spell.uuid, this.#spellEntry(spell, preparable.includes(spell)));
    }
    for (const uuid of state.current) {
      if (state.spells.has(uuid)) continue;
      const spell = fromUuidSync(uuid, { strict: false });
      if (spell) state.spells.set(uuid, this.#spellEntry(spell, true));
    }
    return state;
  }

  /**
   * Row data for a spell, with the Spell Book's icon link and detail line.
   * @param {object} spell - Spell document or index entry
   * @param {boolean} inBook - Whether the class can prepare it now
   * @returns {object} Spell entry
   */
  #spellEntry(spell, inBook) {
    const { level, school } = spell.system;
    return {
      uuid: spell.uuid,
      name: spell.name,
      img: spell.img,
      level,
      school,
      inBook,
      icon: createSpellIconLink(spell),
      details: buildPlayerMetadata(spell, getEnabledPlayerElements(), this.actor)
    };
  }

  /**
   * Classes that have steps, in request order.
   * @returns {object[]} Class states
   */
  #active() {
    return [...this.#requested.keys()].map((id) => this.#classes.get(id)).filter((state) => state?.steps.length);
  }

  /**
   * Every step of every class, in order. The review follows the last.
   * @returns {Array<{classId: string, stepId: string}>} Steps
   */
  #sequence() {
    return this.#active().flatMap((state) => state.steps.map((step) => ({ classId: state.classId, stepId: step.id })));
  }

  /**
   * Index of the active step in the sequence; its length when on the review.
   * @returns {number} Index
   */
  #index() {
    const sequence = this.#sequence();
    if (!this.#cursor) return sequence.length;
    const index = sequence.findIndex((s) => s.classId === this.#cursor.classId && s.stepId === this.#cursor.stepId);
    return index < 0 ? sequence.length : index;
  }

  /**
   * Prepared UUIDs for a class after its picks.
   * @param {object} state - Class state
   * @returns {string[]} Proposed UUIDs
   */
  #proposal(state) {
    const set = new Set([...state.current, ...state.picks.cantrip, ...state.picks.spell, ...state.picks.swapIn]);
    for (const uuid of state.picks.swapOut) set.delete(uuid);
    return [...set];
  }

  /**
   * Whether a class has any picks.
   * @param {object} state - Class state
   * @returns {boolean} Whether anything changes
   */
  #changed(state) {
    return Object.values(state.picks).some((picks) => picks.length);
  }

  /**
   * Re-read the policy of every class with steps.
   */
  async #refreshPolicies() {
    for (const state of this.#active()) state.policy = (await RuleSet.getPolicy(this.actor, state.classId)) ?? state.policy;
  }

  /**
   * Evaluate a class's proposal.
   * @param {object} state - Class state
   * @returns {object} Receipt
   */
  #evaluate(state) {
    const keys = this.#proposal(state).map((uuid) => buildClassSpellKey(state.classId, uuid));
    return SpellManager.evaluate(this.actor, state.classId, keys, { policy: state.policy });
  }

  /**
   * Picks still open for a class.
   * @param {object} state - Class state
   * @returns {number} Remaining picks
   */
  #remaining(state) {
    return state.steps.reduce((sum, step) => sum + Math.max(0, step.count - state.picks[step.id === 'swap' ? 'swapIn' : step.id].length), 0);
  }

  /**
   * Candidate rows for a step, lowest spell level first.
   * @param {object} state - Class state
   * @param {string} list - Picks list the rows write to
   * @returns {object[]} Rows
   */
  #candidates(state, list) {
    const prepared = new Set(state.current);
    const picked = new Set(state.picks[list]);
    const full = picked.size >= LevelUpAssist.#limit(state, list);
    const booked = new Set(state.picks.book);
    const school = state.policy.school;
    const allowance = SpellManager.getAllowance(this.actor, state.classId);
    const swapKinds = new Set(
      ['spell', 'cantrip'].filter((kind) => {
        const budget = SpellManager.budgetOf(allowance[kind]);
        return budget > 0 && (state.mode !== 'rest' || Number.isFinite(budget));
      })
    );
    const kindOf = (spell) => (spell.level === 0 ? 'cantrip' : 'spell');
    const outKinds = new Set(state.picks.swapOut.map((uuid) => kindOf(state.spells.get(uuid))));
    const keep = (spell) => {
      if (list !== 'swapOut' && spell.level > state.policy.maxLevel) return false;
      switch (list) {
        case 'book':
          return spell.level > 0 && !spell.inBook;
        case 'cantrip':
          return spell.level === 0 && !prepared.has(spell.uuid);
        case 'spell':
          return spell.level > 0 && !prepared.has(spell.uuid) && (spell.inBook || booked.has(spell.uuid)) && (!school || school.offSchoolAllowed > 0 || school.schools.includes(spell.school));
        case 'swapOut':
          return prepared.has(spell.uuid) && swapKinds.has(kindOf(spell));
        case 'swapIn':
          return (
            !prepared.has(spell.uuid) &&
            !state.picks.cantrip.includes(spell.uuid) &&
            !state.picks.spell.includes(spell.uuid) &&
            (spell.inBook || booked.has(spell.uuid)) &&
            swapKinds.has(kindOf(spell)) &&
            (!outKinds.size || outKinds.has(kindOf(spell)))
          );
      }
    };
    return [...state.spells.values()]
      .filter(keep)
      .sort((a, b) => a.level - b.level || a.name.localeCompare(b.name))
      .map((spell) => ({ ...spell, list, picked: picked.has(spell.uuid), locked: full && !picked.has(spell.uuid) }));
  }

  /** @override */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    const pending = [...this.#requested].filter(([classId]) => !this.#classes.has(classId));
    const states = await Promise.all(pending.map(([classId, mode]) => this.#setupClass(classId, mode)));
    pending.forEach(([classId], i) => this.#classes.set(classId, states[i]));
    const sequence = this.#sequence();
    if (this.#cursor === undefined) this.#cursor = sequence[0] ?? null;
    const index = this.#index();
    const cursor = sequence[index];
    const active = this.#active();
    const state = cursor && this.#classes.get(cursor.classId);
    if (state) this.#viewed = state.classId;
    else await this.#refreshPolicies();
    const plural = (n) => game.i18n.pluralRules.select(n);
    const receipts = new Map(active.map((s) => [s.classId, this.#evaluate(s)]));
    const shown =
      state ?? active.find((s) => s.classId === this.#reviewClass) ?? active.find((s) => receipts.get(s.classId).violations.length) ?? active.find((s) => s.classId === this.#viewed) ?? active[0];
    if (!state) this.#reviewClass = shown?.classId ?? null;
    context.classTabs = active.map((s) => {
      const conflicts = receipts.get(s.classId).violations.length;
      const remaining = this.#remaining(s);
      const status = conflicts ? 'conflicts' : remaining ? 'todo' : 'ready';
      const count = conflicts || remaining;
      return {
        classId: s.classId,
        name: s.name,
        img: s.img,
        level: _loc('SPELLBOOK.Assist.Level', { level: this.actor.spellcastingClasses?.[s.classId]?.system.levels ?? '' }),
        status,
        statusLabel: status === 'ready' ? _loc('SPELLBOOK.Assist.Status.ready') : _loc(`SPELLBOOK.Assist.Status.${status}.${plural(count)}`, { count }),
        done: !remaining,
        active: s === shown
      };
    });
    context.dots = [...sequence, null].map((_s, i) => ({ active: i === index, done: i < index }));
    context.isFirst = index === 0;
    context.isReview = !cursor;
    context.empty = !sequence.length;
    if (state) {
      const step = state.steps.find((s) => s.id === cursor.stepId);
      const picked = state.picks[step.id === 'swap' ? 'swapIn' : step.id].length;
      if (state.noList) context.noList = _loc('SPELLBOOK.Assist.NoList', { class: state.name });
      const section = (id, label, rows) => ({ id, label, rows, collapsed: this.#collapsed.has(id) });
      if (step.id === 'swap') {
        context.sections = [
          section('swapOut', _loc('SPELLBOOK.Assist.SwapOut'), this.#candidates(state, 'swapOut')),
          section('swapIn', _loc('SPELLBOOK.Assist.SwapIn'), this.#candidates(state, 'swapIn'))
        ];
        const name = (uuid) => state.spells.get(uuid)?.name ?? uuid;
        context.swapPairs = state.picks.swapOut.map((uuid, i) => ({ out: name(uuid), in: state.picks.swapIn[i] ? name(state.picks.swapIn[i]) : '…' }));
      } else {
        const byLevel = Map.groupBy(this.#candidates(state, step.id), (row) => row.level);
        context.sections = [...byLevel].map(([level, rows]) => section(String(level), CONFIG.DND5E.spellLevels[level], rows));
      }
      context.step = {
        ...step,
        meter: Array.from({ length: step.count }, (_v, i) => i < picked),
        countLabel: _loc(`SPELLBOOK.Assist.Swaps.${plural(step.count)}`, { count: step.count })
      };
      context.heading = { title: _loc(`SPELLBOOK.Assist.Step.${step.id}`), hint: _loc(`SPELLBOOK.Assist.Hint.${step.id}.${plural(step.count)}`, { count: step.count }) };
      context.picked = picked;
      context.query = this.#query;
      const left = step.count - picked;
      context.stepDone = step.id === 'swap' ? picked > 0 : left <= 0;
      if (step.id === 'swap' && !state.picks.swapOut.length) context.nextLabel = _loc('ATLAS.Common.Skip');
      else if (step.id !== 'swap' && left > 0) context.nextLabel = _loc('SPELLBOOK.Assist.NextLeft', { count: left });
      else context.nextLabel = _loc('ATLAS.Common.Next');
      return context;
    }
    if (shown) context.review = this.#reviewSection(shown, receipts.get(shown.classId));
    if (!context.empty) context.heading = { title: _loc('SPELLBOOK.Assist.Step.review'), hint: _loc('SPELLBOOK.Assist.Hint.review') };
    const override = game.user.isGM;
    const blocking = active.filter((s) => this.#changed(s) && SpellManager.isBlocked(this.actor, receipts.get(s.classId), override));
    const conflicts = blocking.reduce((sum, s) => sum + receipts.get(s.classId).violations.length, 0);
    context.blocked = conflicts > 0;
    context.confirmLabel = conflicts ? _loc(`SPELLBOOK.Assist.Resolve.${plural(conflicts)}`, { count: conflicts }) : _loc('ATLAS.Common.Confirm');
    return context;
  }

  /**
   * Review data for one class: grouped changes with their conflicts, and conflicts on no change.
   * @param {object} state - Class state
   * @param {object} receipt - The class's receipt
   * @returns {object} Review section
   */
  #reviewSection(state, receipt) {
    const issues = new Map();
    const general = [];
    for (const v of receipt.violations) {
      const uuid = v.key ? parseClassSpellKey(v.key).spellUuid : null;
      const subject = uuid ? (state.spells.get(uuid)?.name ?? fromUuidSync(uuid, { strict: false })?.name ?? uuid) : state.name;
      const text = `${subject} ${SpellManager.describeViolation(v)}`;
      if (uuid) issues.set(uuid, [...(issues.get(uuid) ?? []), text]);
      else general.push(text);
    }
    const stepOf = (uuid) => ['book', 'cantrip', 'spell'].find((id) => state.picks[id].includes(uuid)) ?? (state.picks.swapIn.includes(uuid) || state.picks.swapOut.includes(uuid) ? 'swap' : null);
    const row = (uuid, change) => {
      const spell = state.spells.get(uuid) ?? { uuid, name: uuid };
      const issue = issues.get(uuid)?.join(' ');
      issues.delete(uuid);
      const step = stepOf(uuid);
      return { ...spell, change, changeLabel: _loc(`SPELLBOOK.Assist.Change.${change}`), issue, fixStep: issue && state.steps.some((s) => s.id === step) ? step : null };
    };
    const uuids = (keys) => keys.map((key) => parseClassSpellKey(key).spellUuid);
    const adds = uuids(receipt.adds);
    const groups = [
      { id: 'book', rows: state.picks.book.map((uuid) => row(uuid, 'book')) },
      { id: 'cantrip', rows: adds.filter((uuid) => state.spells.get(uuid)?.level === 0).map((uuid) => row(uuid, 'learned')) },
      { id: 'spell', rows: adds.filter((uuid) => state.spells.get(uuid)?.level !== 0).map((uuid) => row(uuid, 'prepared')) },
      { id: 'drop', rows: uuids(receipt.drops).map((uuid) => row(uuid, 'dropped')) }
    ]
      .filter((group) => group.rows.length)
      .map((group) => ({ ...group, label: _loc(`SPELLBOOK.Assist.Group.${group.id}`) }));
    for (const texts of issues.values()) general.push(...texts);
    return { classId: state.classId, name: state.name, groups, general, count: groups.reduce((sum, g) => sum + g.rows.length, 0), unchanged: !this.#changed(state) };
  }

  /** @override */
  _onRender(context, options) {
    super._onRender(context, options);
    const input = this.element.querySelector('.assist-search input');
    if (!input) return;
    const filter = () => {
      this.#query = input.value;
      const query = this.#query.trim().toLocaleLowerCase();
      for (const row of this.element.querySelectorAll('.assist-row')) row.hidden = !!query && !row.dataset.name.toLocaleLowerCase().includes(query);
      for (const section of this.element.querySelectorAll('.assist-body .spell-level')) section.hidden = !section.querySelector('.assist-row:not([hidden])');
    };
    input.addEventListener('input', filter);
    filter();
  }

  /** @override */
  _onFirstRender(context, options) {
    super._onFirstRender(context, options);
    const onActor = (actor) => actor?.uuid === this.actor.uuid && this.#refresh();
    const onItem = (item) => onActor(item.parent);
    this.#hooks = [
      ['updateActor', onActor],
      ['createItem', onItem],
      ['updateItem', onItem],
      ['deleteItem', onItem]
    ].map(([hook, fn]) => [hook, Hooks.on(hook, fn)]);
  }

  /** @override */
  _onClose(options) {
    super._onClose(options);
    for (const [hook, id] of this.#hooks) Hooks.off(hook, id);
    this.#hooks = [];
  }

  /**
   * Toggle a pick, dropping the oldest past the step's count.
   * @this {LevelUpAssist}
   * @param {PointerEvent} event - The click
   * @param {HTMLElement} target - The row
   */
  static #onPick(event, target) {
    if (event.target.closest('.content-link')) return;
    const { uuid, list } = target.dataset;
    const state = this.#classes.get(this.#cursor.classId);
    const picks = state.picks[list];
    const index = picks.indexOf(uuid);
    if (index >= 0) picks.splice(index, 1);
    else if (picks.length < LevelUpAssist.#limit(state, list)) picks.push(uuid);
    else return;
    if (list === 'swapOut') {
      const kinds = new Set(state.picks.swapOut.map((u) => state.spells.get(u)?.level === 0));
      state.picks.swapIn = state.picks.swapIn.filter((u) => kinds.has(state.spells.get(u)?.level === 0));
    }
    if (list === 'book') state.picks.spell = state.picks.spell.filter((u) => state.spells.get(u)?.inBook || picks.includes(u));
    this.render();
  }

  /**
   * How many picks a list allows.
   * @param {object} state - Class state
   * @param {string} list - Picks list
   * @returns {number} Pick limit
   */
  static #limit(state, list) {
    const stepId = list === 'swapOut' || list === 'swapIn' ? 'swap' : list;
    return state.steps.find((s) => s.id === stepId)?.count ?? 0;
  }

  /** @this {LevelUpAssist} */
  static #onNext() {
    this.#cursor = this.#sequence()[this.#index() + 1] ?? null;
    this.render();
  }

  /** @this {LevelUpAssist} */
  static #onBack() {
    this.#cursor = this.#sequence()[Math.max(this.#index() - 1, 0)] ?? null;
    this.render();
  }

  /**
   * Jump to a class's first step, or show its review.
   * @this {LevelUpAssist}
   * @param {PointerEvent} _event - The click
   * @param {HTMLElement} target - The class button
   */
  static #onSelectClass(_event, target) {
    const { classId } = target.dataset;
    if (this.#cursor === null) this.#reviewClass = classId;
    else this.#cursor = this.#sequence().find((s) => s.classId === classId) ?? this.#cursor;
    this.render();
  }

  /**
   * Collapse or expand a list section.
   * @this {LevelUpAssist}
   * @param {PointerEvent} _event - The click
   * @param {HTMLElement} target - The section heading
   */
  static #onToggleLevel(_event, target) {
    const { level } = target.dataset;
    if (!this.#collapsed.delete(level)) this.#collapsed.add(level);
    this.render();
  }

  /**
   * Jump from a review conflict to the step that made it.
   * @this {LevelUpAssist}
   * @param {PointerEvent} _event - The click
   * @param {HTMLElement} target - The Fix button
   */
  static #onFix(_event, target) {
    const { classId, stepId } = target.dataset;
    this.#cursor = { classId, stepId };
    this.render();
  }

  /** Warn that nothing saved and show the review with its conflicts. */
  #showBlocked() {
    ui.notifications.warn(_loc('SPELLBOOK.Assist.Blocked', { name: this.actor.name }));
    this.#reviewClass = null;
    this.#cursor = null;
    this.render();
  }

  /**
   * Copy a class's spellbook picks as free copies.
   * @param {object} state - Class state
   */
  async #copyBookPicks(state) {
    for (const uuid of state.picks.book) await WizardBook.copySpell(this.actor, state.classId, uuid, 0, 0, WIZARD_SPELL_SOURCE.FREE);
  }

  /**
   * Save every changed class through the referee, only when none of them is blocked.
   * @this {LevelUpAssist}
   */
  static async #onConfirm() {
    const override = game.user.isGM;
    await this.#refreshPolicies();
    const changed = this.#active().filter((state) => this.#changed(state));
    if (changed.some((state) => SpellManager.isBlocked(this.actor, this.#evaluate(state), override))) {
      this.#showBlocked();
      return;
    }
    for (const state of changed) await this.#copyBookPicks(state);
    for (const state of changed) {
      const result = await SpellManager.savePreparedUuids(this.actor, state.classId, this.#proposal(state), { override });
      if (result.blocked) {
        this.#showBlocked();
        return;
      }
    }
    ui.notifications.info(_loc('SPELLBOOK.Assist.Saved', { name: this.actor.name }));
    this.close();
  }

  /**
   * Hand every class's picks to the Spell Book as unsaved changes, showing the active class.
   * @this {LevelUpAssist}
   */
  static async #onOpenBook() {
    const changed = this.#active().filter((state) => this.#changed(state));
    for (const state of changed) await this.#copyBookPicks(state);
    await SpellManager.handleSpellbookOpen(this.actor);
    const book = foundry.applications.instances.get('player-spell-book');
    let app = book;
    if (book?.actor === this.actor) {
      book.bringToFront();
      await book.reloadAllClasses();
    } else {
      app = new SpellBook({ actor: this.actor });
      await app.render({ force: true });
    }
    const shown = this.#viewed;
    const ordered = [...changed.filter((s) => s.classId !== shown), ...changed.filter((s) => s.classId === shown)];
    for (const state of ordered) await app.stagePending(state.classId, this.#proposal(state));
    this.close();
  }
}

/**
 * Offer the Assist after advancement, or leave a hint for the owning player.
 * @param {object} manager - The dnd5e advancement manager
 */
export async function onAssistAdvancement(manager) {
  const actor = manager?.actor;
  if (!actor?.spellcastingClasses || !actor.isOwner) return;
  const classIds = Object.keys(actor.spellcastingClasses);
  for (const classId of classIds) await SpellManager.creditAllowance(actor, classId, 'levelUp');
  const playerOwner = actor.hasPlayerOwner;
  if (game.user.isGM && playerOwner) {
    const pending = [];
    for (const classId of classIds) if ((await LevelUpAssist.todo(actor, classId)).total) pending.push(classId);
    if (pending.length) await actor.update(Object.fromEntries(pending.map((id) => [`flags.${MODULE.ID}.${FLAGS.PREP_ALLOWANCE}.${id}.assistPending`, true])));
    return;
  }
  await LevelUpAssist.prompt(actor, classIds);
}

/**
 * On a player's sheet open, show the prompt the GM's level up left behind.
 * @param {object} actor - The actor
 */
export async function promptPendingAssist(actor) {
  if (game.user.isGM || !actor.isOwner) return;
  const allowance = actor.getFlag(MODULE.ID, FLAGS.PREP_ALLOWANCE) ?? {};
  const pending = Object.keys(allowance).filter((id) => allowance[id]?.assistPending);
  if (!pending.length) return;
  await actor.update(Object.fromEntries(pending.map((id) => [`flags.${MODULE.ID}.${FLAGS.PREP_ALLOWANCE}.${id}.-=assistPending`, null])));
  await LevelUpAssist.prompt(actor, pending);
}
