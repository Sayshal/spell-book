import {
  ASSETS,
  CLASS_RULE_NAMES,
  ENFORCEMENT_MODES,
  FLAGS,
  HOOKS,
  MODULE,
  RITUAL_CASTING_MODES,
  SEARCH_DEBOUNCE_DELAY,
  SETTINGS,
  TAB_IDS,
  TAB_PREFIXES,
  TEMPLATES,
  VIOLATIONS,
  WIZARD_DEFAULTS,
  WIZARD_SPELL_SOURCE
} from '../constants.mjs';
import { buildClassSpellKey, getConfigLabel, getSpellSourceDocument, getTargetUserId, isGrantedSpell, loadUserSpellData, parseClassSpellKey, scanForScrollSpells } from '../data/_module.mjs';
import { ClassRules, LoadoutSelector, SpellComparison, SpellNotes } from '../dialogs/_module.mjs';
import { refreshChrisPremades } from '../integrations/chris-premades.mjs';
import { ClassManager, Loadouts, PartyMode, RuleSet, SpellDataManager, SpellManager, WizardBook } from '../managers/_module.mjs';
import {
  addSpellToActorFavorites,
  createSpellIconLink,
  detachedRenderOptions,
  enrichSingleSpell,
  extractSpellFilterData,
  findActorSpellByUuid,
  getActorFavoriteSpells,
  getEnabledPlayerElements,
  getFilterState,
  removeSpellFromActorFavorites
} from '../ui/_module.mjs';
import { requestCopyApproval } from '../utils/copy-approval.mjs';
import { requestPrepApproval } from '../utils/prep-approval.mjs';
import { offerStalePreparedRemoval } from '../utils/stale-spells.mjs';
import { LevelUpAssist } from './level-up-assist.mjs';
import { PartyCoordinator } from './party-coordinator.mjs';
import { SpellListManager } from './spell-list-manager.mjs';

const { ApplicationV2, HandlebarsApplicationMixin } = foundry.applications.api;

/**
 * Main player-facing spell book.
 * @extends HandlebarsApplicationMixin(ApplicationV2)
 */
export class SpellBook extends HandlebarsApplicationMixin(ApplicationV2) {
  /** @override */
  static DEFAULT_OPTIONS = {
    id: 'player-spell-book',
    classes: ['spell-book', 'player-spell-book'],
    tag: 'form',
    form: {
      handler: SpellBook.formHandler,
      closeOnSubmit: false,
      submitOnChange: false
    },
    window: { frame: false, positioned: true },
    position: { height: 850, width: 700 },
    actions: {
      toggleFavorite: SpellBook.#onToggleFavorite,
      compareSpell: SpellBook.#onCompareSpell,
      editNote: SpellBook.#onEditNote,
      learnSpell: SpellBook.#onLearnSpell,
      unlearnSpell: SpellBook.#onUnlearnSpell,
      learnSpellFromScroll: SpellBook.#onLearnSpellFromScroll,
      openLoadoutDialog: SpellBook.#onOpenLoadoutDialog,
      openSettings: SpellBook.#onOpenSettings,
      openPartyManager: SpellBook.#onOpenPartyManager,
      toggleSpellHeader: SpellBook.#onToggleSpellLevel,
      saveSpells: SpellBook.#onSaveSpells,
      requestPrepApproval: SpellBook.#onRequestPrepApproval,
      resetState: SpellBook.#onResetState,
      openManager: SpellBook.#onOpenManager,
      openAssist: SpellBook.#onOpenAssist,
      closeSpellBook: SpellBook.#onClose
    }
  };

  /** @override */
  static PARTS = {
    header: { template: TEMPLATES.APPS.PLAYER.HEADER },
    sidebar: { template: TEMPLATES.APPS.PLAYER.SIDEBAR }
  };

  /** @override */
  static TABS = { primary: { tabs: [], initial: null } };

  /** @type {Map<string, { allResults: object[], elements: Map<object, HTMLElement>, loaded: boolean }>} Per-class runtime state; only `loaded: false` while a tab's data is fetched */
  #state = new Map();

  /** @type {object|null} Filter dropdown options gathered from the loaded class tabs */
  #filterOptions = null;

  /** @type {Function} Debounced filter application bound to search inputs */
  #debouncedApplyFilters = null;

  /** @type {Set<string>} Spell UUIDs selected for comparison */
  #comparisonSet = new Set();

  /** @type {SpellComparison|null} Active spell comparison dialog. */
  #comparisonDialog = null;

  /** @type {Map<string, Map<string, boolean>>} Pending checkbox changes per tab, keyed by spell UUID */
  #pendingChanges = new Map();

  /** @type {Map<string, object>} Latest referee receipt per class tab */
  #receipts = new Map();

  /** @type {Map<string, string[]>} Spell UUIDs ticked per tab, oldest first, so the referee flags the newest picks */
  #tickOrder = new Map();

  /** @type {Map<string, number>} Render sequence per tab, so a slow receipt never overwrites a newer one */
  #receiptSeq = new Map();

  /** @type {boolean} Whether a save is running, so a double-click can't save twice */
  #saving = false;

  /** @type {boolean} Whether item hooks asked for a reload mid-save, before the prepared flag was written */
  #reloadAfterSave = false;

  /**
   * @param {object} [options] - Application options
   * @param {object} options.actor - The actor whose spell book to display
   */
  constructor({ actor, ...options } = {}) {
    super(options);
    this.actor = actor;
    this.#debouncedApplyFilters = foundry.utils.debounce(() => this.#applyFiltersForActive(), SEARCH_DEBOUNCE_DELAY);
  }

  /** @override */
  get title() {
    return _loc('SPELLBOOK.Application.ActorTitle', { name: this.actor.name });
  }

  /** @override */
  bringToFront() {
    if (!this.element) return;
    this.position.zIndex = ++ApplicationV2._maxZ;
    this.element.style.zIndex = String(this.position.zIndex);
    ui.activeWindow = this;
  }

  /** @override */
  _configureRenderParts(options) {
    const parts = super._configureRenderParts(options);
    const classes = ClassManager.detectSpellcastingClasses(this.actor);
    for (const id of Object.keys(classes)) parts[id] = { template: TEMPLATES.APPS.PLAYER.TAB_PREPARE, templates: [], scrollable: ['.spell-list-items'] };
    for (const wiz of ClassManager.getWizardEnabledClasses(this.actor))
      parts[`wizardbook-${wiz.identifier}`] = { template: TEMPLATES.APPS.PLAYER.TAB_LEARN, templates: [], scrollable: ['.spell-list-items'] };
    if (this.#hasGrantedSpells()) parts[TAB_IDS.GRANTED] = { template: TEMPLATES.APPS.PLAYER.TAB_GRANTED, templates: [], scrollable: ['.spell-list-items'] };
    return parts;
  }

  /** @override */
  async _preparePartContext(partId, context, options) {
    const partContext = await super._preparePartContext(partId, context, options);
    if (partId !== 'sidebar' && context.tabs?.[partId]) partContext.tab = context.tabs[partId];
    return partContext;
  }

  /** @override */
  #prepareTabs(group) {
    if (group !== 'primary') return super._prepareTabs(group);
    const tabs = {};
    const classes = ClassManager.detectSpellcastingClasses(this.actor);
    const classIds = Object.keys(classes);
    const hasGranted = this.#hasGrantedSpells();
    this.tabGroups.primary ??= classIds[0] ?? (hasGranted ? TAB_IDS.GRANTED : null);
    for (const id of classIds) {
      const active = this.tabGroups.primary === id;
      tabs[id] = { id, group: 'primary', active, cssClass: active ? 'active' : '', label: classes[id].name, img: classes[id].img, mode: 'prepare', classIdentifier: id };
    }
    for (const wiz of ClassManager.getWizardEnabledClasses(this.actor)) {
      const id = `wizardbook-${wiz.identifier}`;
      const active = this.tabGroups.primary === id;
      tabs[id] = {
        id,
        group: 'primary',
        active,
        cssClass: active ? 'active' : '',
        label: _loc('SPELLBOOK.Wizard.SpellbookTab', { class: wiz.classItem.name }),
        img: ASSETS.MODULE_ICON,
        mode: 'learn',
        classIdentifier: wiz.identifier
      };
    }
    if (hasGranted) {
      const active = this.tabGroups.primary === TAB_IDS.GRANTED;
      tabs[TAB_IDS.GRANTED] = {
        id: TAB_IDS.GRANTED,
        group: 'primary',
        active,
        cssClass: active ? 'active' : '',
        label: _loc('SPELLBOOK.Granted.TabLabel'),
        img: ASSETS.MODULE_ICON,
        mode: 'granted',
        classIdentifier: ''
      };
    }
    return tabs;
  }

  /** @override */
  async _prepareContext(options) {
    const context = await super._prepareContext(options);
    context.actor = this.actor;
    const tabs = this.#prepareTabs('primary');
    const tabArr = Object.values(tabs);
    context.tabs = tabs;
    context.tabArr = tabArr;
    context.prepareTabs = tabArr.filter((t) => t.mode === 'prepare');
    context.learnTabs = tabArr.filter((t) => t.mode === 'learn');
    context.hasParty = !!PartyMode.getPrimaryGroupForActor(this.actor);
    context.partyModeActive = this.actor.getFlag(MODULE.ID, FLAGS.PARTY_MODE_ENABLED) || false;
    context.isGM = game.user.isGM;
    context.assist = await this.#assistBadge();
    return context;
  }

  /**
   * Stage a prepared list for a class as unsaved changes and show that class.
   * @param {string} classId - The class identifier
   * @param {string[]} uuids - UUIDs to show as prepared
   */
  stagePending(classId, uuids) {
    const target = new Set(uuids);
    const changes = new Map();
    for (const uuid of new Set([...this.getCurrentPreparedUuids(classId), ...target])) changes.set(uuid, target.has(uuid));
    if (this.tabGroups.primary !== classId) this.changeTab(classId, 'primary');
    this.#pendingChanges.set(classId, changes);
    this.#restorePendingChanges(classId);
    this.#applyResultVisibility(classId);
    this.#renderReceipt(classId);
  }

  /** @override */
  _attachFrameListeners() {
    super._attachFrameListeners();
    this.element.addEventListener('mousedown', () => this.bringToFront(), { capture: false });
  }

  /** @override */
  _attachPartListeners(partId, htmlElement, options) {
    super._attachPartListeners(partId, htmlElement, options);
    if (partId === 'sidebar') {
      const searchInput = htmlElement.querySelector('[name="filter-name"]');
      if (searchInput) searchInput.addEventListener('input', this.#debouncedApplyFilters);
      const partyBtn = htmlElement.querySelector('[data-action="openPartyManager"]');
      if (partyBtn) {
        partyBtn.addEventListener('contextmenu', async (event) => {
          event.preventDefault();
          const current = this.actor.getFlag(MODULE.ID, FLAGS.PARTY_MODE_ENABLED) || false;
          await this.actor.setFlag(MODULE.ID, FLAGS.PARTY_MODE_ENABLED, !current);
          partyBtn.classList.toggle('active', !current);
          ui.notifications.info(_loc(current ? 'SPELLBOOK.Party.ModeDisabled' : 'SPELLBOOK.Party.ModeEnabled'));
          this.#invalidateAndReload(this.tabGroups.primary);
        });
      }
      const loadoutBtn = htmlElement.querySelector('[data-action="openLoadoutDialog"]');
      if (loadoutBtn) this.#attachLoadoutQuickSelect(loadoutBtn);
      return;
    }
    htmlElement.addEventListener('change', (event) => {
      const cb = event.target.closest('input[type="checkbox"]');
      if (!cb?.dataset?.uuid) return;
      event.stopPropagation();
      const tabId = htmlElement.dataset.tab;
      const sbCheckbox = cb.closest('.sb-checkbox');
      if (sbCheckbox) sbCheckbox.classList.toggle('checked', cb.checked);
      const spellItem = cb.closest('.spell-item');
      if (spellItem) spellItem.classList.toggle('prepared-spell', cb.checked);
      if (tabId) {
        const order = (this.#tickOrder.get(tabId) ?? []).filter((uuid) => uuid !== cb.dataset.uuid);
        if (cb.checked) order.push(cb.dataset.uuid);
        this.#tickOrder.set(tabId, order);
      }
      if (tabId && !this.#isLearnTab(tabId)) this.#renderReceipt(tabId);
    });
  }

  /** @override */
  _onFirstRender(context, options) {
    super._onFirstRender(context, options);
    new foundry.applications.ux.ContextMenu.implementation(this.element, '[data-action="toggleControls"]', [], {
      eventName: 'click',
      fixed: true,
      jQuery: false,
      onOpen: () => (ui.context.menuItems = Array.from(this._headerControlContextEntries()))
    });
    Hooks.callAll(HOOKS.SPELL_BOOK_OPENED, { actor: this.actor, app: this });
    if (this.tabGroups.primary) this.#loadClassData(this.tabGroups.primary);
    this.#checkStalePrepared();
  }

  /** Offer to unprepare spells that left their class's spell list, then reload the affected tabs. */
  async #checkStalePrepared() {
    if (!this.actor.isOwner) return;
    const changed = await offerStalePreparedRemoval(this.actor, Object.keys(this.actor.spellcastingClasses ?? {}), detachedRenderOptions(this));
    for (const classId of changed) if (this.#state.has(classId)) this.#invalidateAndReload(classId);
  }

  /** @override */
  _onRender(context, options) {
    super._onRender(context, options);
    this.#enableDragging();
  }

  /** Enable drag-to-move via the header strip and resize via a corner handle. Re-wires on every render since PART DOM is replaced. */
  #enableDragging() {
    const dragHandle = this.element?.querySelector('.spell-book-header');
    if (!dragHandle || dragHandle.dataset.dragWired === '1') return;
    dragHandle.dataset.dragWired = '1';
    this.#ensureResizeHandle();
    const drag = new foundry.applications.ux.Draggable.implementation(this, this.element, dragHandle, { selector: '.spell-book-resize-handle' });
    const originalMouseDown = drag._onDragMouseDown.bind(drag);
    drag._onDragMouseDown = (event) => {
      if (event.target.closest('button, a, input, select, [data-action], .spell-book-resize-handle')) return;
      originalMouseDown(event);
    };
    const originalMouseUp = drag._onDragMouseUp.bind(drag);
    drag._onDragMouseUp = (event) => {
      originalMouseUp(event);
      const { left, top, width, height } = this.position;
      game.settings.set(MODULE.ID, SETTINGS.SPELL_BOOK_POSITION, { left, top, width, height });
    };
    const originalResizeUp = drag._onResizeMouseUp.bind(drag);
    drag._onResizeMouseUp = (event) => {
      originalResizeUp(event);
      const { left, top, width, height } = this.position;
      game.settings.set(MODULE.ID, SETTINGS.SPELL_BOOK_POSITION, { left, top, width, height });
    };
  }

  /** No-op shim for Foundry Draggable, which calls `app._onResize` after a resize drag ends. */
  _onResize() {}

  /** Inject the resize handle into the app root once. Idempotent across re-renders. */
  #ensureResizeHandle() {
    if (!this.element || this.element.querySelector(':scope > .spell-book-resize-handle')) return;
    const handle = document.createElement('div');
    handle.className = 'spell-book-resize-handle';
    handle.setAttribute('aria-label', _loc('ATLAS.Common.Resize'));
    this.element.appendChild(handle);
  }

  /** @override */
  changeTab(tab, group, options) {
    if (group === 'primary') this.#savePendingChanges();
    super.changeTab(tab, group, options);
    if (group !== 'primary') return;
    if (!this.#state.get(tab)?.loaded) {
      this.#loadClassData(tab);
      return;
    }
    this.#restorePendingChanges(tab);
    this.#applyResultVisibility(tab);
  }

  /**
   * Read UUIDs currently marked prepared in a class tab, using live checkbox state if loaded.
   * @param {string} classIdentifier - The class tab id
   * @returns {string[]} UUIDs flagged as prepared
   */
  getCurrentPreparedUuids(classIdentifier) {
    const panel = this.#getPanelEl(classIdentifier);
    const checkboxes = panel?.querySelectorAll('input[type="checkbox"][data-uuid]');
    if (checkboxes?.length)
      return Array.from(checkboxes)
        .filter((cb) => cb.checked)
        .map((cb) => cb.dataset.uuid);
    const uuids = new Set(SpellManager.getPreparedUuids(this.actor, classIdentifier));
    for (const [uuid, checked] of this.#pendingChanges.get(classIdentifier) ?? []) {
      if (checked) uuids.add(uuid);
      else uuids.delete(uuid);
    }
    return [...uuids];
  }

  /** Capture current checkbox states for the active tab before switching away. */
  #savePendingChanges() {
    const activeTab = this.tabGroups.primary;
    if (!activeTab || this.#isLearnTab(activeTab)) return;
    const checkboxes = this.#getPanelEl(activeTab)?.querySelectorAll('input[type="checkbox"][data-uuid]');
    if (!checkboxes?.length) return;
    const changes = new Map();
    for (const cb of checkboxes) changes.set(cb.dataset.uuid, cb.checked);
    this.#pendingChanges.set(activeTab, changes);
  }

  /** Reduce the active tab's pending state to its unsaved ticks, so a reload keeps them and still shows newly saved spells. */
  #keepUnsavedTicks() {
    const activeTab = this.tabGroups.primary;
    const checkboxes = this.#getPanelEl(activeTab)?.querySelectorAll('input[type="checkbox"][data-uuid]');
    if (!checkboxes?.length) return;
    const unsaved = Array.from(checkboxes).filter((cb) => cb.checked !== (cb.dataset.wasPrepared === 'true'));
    if (unsaved.length) this.#pendingChanges.set(activeTab, new Map(unsaved.map((cb) => [cb.dataset.uuid, cb.checked])));
    else this.#pendingChanges.delete(activeTab);
  }

  /**
   * Restore pending checkbox states after a tab re-renders.
   * @param {string} tabId - The class tab id whose pending state should be reapplied
   */
  #restorePendingChanges(tabId) {
    const changes = this.#pendingChanges.get(tabId);
    if (!changes?.size) return;
    const panel = this.#getPanelEl(tabId);
    if (!panel) return;
    for (const cb of panel.querySelectorAll('input[type="checkbox"][data-uuid]')) {
      const pending = changes.get(cb.dataset.uuid);
      if (pending !== undefined && cb.checked !== pending) {
        cb.checked = pending;
        const label = cb.closest('.sb-checkbox');
        if (label) label.classList.toggle('checked', pending);
        const spellItem = cb.closest('.spell-item');
        if (spellItem) spellItem.classList.toggle('prepared-spell', pending);
      }
    }
  }

  /** @override */
  _onClose(options) {
    super._onClose(options);
    this.#state.clear();
    const { top, left, width, height } = this.position;
    game.settings.set(MODULE.ID, SETTINGS.SPELL_BOOK_POSITION, { top, left, width, height });
    Hooks.callAll(HOOKS.SPELL_BOOK_CLOSED, { actor: this.actor });
  }

  /**
   * Get the DOM `<section>` for a specific class tab.
   * @param {string} tabId - The tab id (may include `wizardbook-` prefix)
   * @returns {HTMLElement|null} The panel element, or null if not rendered
   */
  #getPanelEl(tabId) {
    return this.element?.querySelector(`.tab[data-tab="${CSS.escape(tabId)}"]`) ?? null;
  }

  /**
   * Resolve a tab identifier to the underlying class identifier.
   * @param {string} tabId - Tab identifier (may include `wizardbook-` prefix)
   * @returns {string} The base class identifier
   */
  #resolveClassId(tabId) {
    return tabId?.startsWith(TAB_PREFIXES.WIZARD_BOOK) ? tabId.slice(TAB_PREFIXES.WIZARD_BOOK.length) : tabId;
  }

  /**
   * Whether the actor owns any granted spells.
   * @returns {boolean} True when the granted tab should render
   */
  #hasGrantedSpells() {
    return this.actor.itemTypes.spell.some(isGrantedSpell);
  }

  /**
   * Whether a given tab id is the granted spells tab.
   * @param {string} tabId - The tab id
   * @returns {boolean} True for the granted spells tab
   */
  #isGrantedTab(tabId) {
    return tabId === TAB_IDS.GRANTED;
  }

  /**
   * Whether a given tab id is a wizard learn-mode tab.
   * @param {string} tabId - The tab id
   * @returns {boolean} True if the tab id is a wizardbook-* identifier
   */
  #isLearnTab(tabId) {
    return tabId?.startsWith(TAB_PREFIXES.WIZARD_BOOK) ?? false;
  }

  /**
   * Toggle a spell's favorite state on the actor.
   * @this {SpellBook}
   * @param {Event} _event - The triggering event
   * @param {HTMLElement} target - The favorite toggle button or child element
   */
  static async #onToggleFavorite(_event, target) {
    const btn = target.closest('.spell-favorite-toggle') || target;
    const uuid = btn.dataset.uuid;
    if (!uuid) return;
    const wasFavorited = btn.classList.contains('favorited');
    const saved = wasFavorited ? await removeSpellFromActorFavorites(uuid, this.actor) : await addSpellToActorFavorites(uuid, this.actor);
    if (!saved) return;
    btn.classList.toggle('favorited');
    const icon = btn.querySelector('i');
    if (icon) icon.className = `${wasFavorited ? 'fa-regular' : 'fa-solid'} fa-star`;
  }

  /**
   * Toggle a spell in/out of the comparison set.
   * @this {SpellBook}
   * @param {Event} _event - The triggering event
   * @param {HTMLElement} target - The comparison icon element
   */
  static async #onCompareSpell(_event, target) {
    const icon = target.closest('.spell-compare-icon') || target;
    const uuid = icon.dataset.uuid;
    if (!uuid) return;
    if (this.#comparisonSet.has(uuid)) {
      this.#comparisonSet.delete(uuid);
      icon.classList.remove('active');
    } else {
      this.#comparisonSet.add(uuid);
      icon.classList.add('active');
    }
    if (this.#comparisonSet.size >= 2) {
      if (!this.#comparisonDialog) {
        this.#comparisonDialog = new SpellComparison({
          spellUuids: Array.from(this.#comparisonSet),
          onClose: () => {
            this.#comparisonDialog = null;
            this.#comparisonSet.clear();
            this.element?.querySelectorAll('.spell-compare-icon.active').forEach((el) => el.classList.remove('active'));
          }
        });
        await this.#comparisonDialog.render({ force: true, ...detachedRenderOptions(this) });
      } else {
        this.#comparisonDialog.spellUuids = Array.from(this.#comparisonSet);
        await this.#comparisonDialog.render({ force: false, ...detachedRenderOptions(this) });
        this.#comparisonDialog.bringToFront();
      }
    } else if (this.#comparisonDialog) {
      await this.#comparisonDialog.close();
      this.#comparisonDialog = null;
    }
  }

  /**
   * Open the spell notes editor dialog.
   * @this {SpellBook}
   * @param {Event} _event - The triggering event
   * @param {HTMLElement} target - The notes icon element
   */
  static #onEditNote(_event, target) {
    const icon = target.closest('.spell-notes-icon') || target;
    const uuid = icon.dataset.uuid;
    if (!uuid) return;
    new SpellNotes({ spellUuid: uuid, actor: this.actor }).render({ force: true, ...detachedRenderOptions(this) });
  }

  /**
   * Add a spell to the wizard's spellbook journal.
   * @this {SpellBook}
   * @param {Event} _event - The triggering event
   * @param {HTMLElement} target - The learn button element
   */
  static async #onLearnSpell(_event, target) {
    if (target.getAttribute('aria-disabled') === 'true') return;
    const uuid = target.dataset.uuid;
    const baseClass = this.#resolveClassId(this.tabGroups.primary);
    if (!uuid || !baseClass) return;
    const spell = fromUuidSync(uuid);
    if (!spell) return;
    const { cost, isFree } = await WizardBook.getCopyingCost(this.actor, baseClass, spell);
    const time = WizardBook.getCopyingMinutes(this.actor, baseClass, spell);
    if (!isFree) {
      const costText = _loc('SPELLBOOK.Wizard.SpellCopyCost', { cost });
      const content = await foundry.applications.handlebars.renderTemplate(TEMPLATES.DIALOGS.WIZARD_LEARN_SPELL, { spell, costText, time: WizardBook.formatCopyingTime(time) });
      const confirmed = await foundry.applications.api.DialogV2.confirm({
        classes: ['spell-book'],
        window: { title: _loc('SPELLBOOK.Wizard.LearnSpellTitle', { name: spell.name }) },
        content,
        rejectClose: false,
        renderOptions: detachedRenderOptions(this)
      });
      if (!confirmed) return;
      if (game.settings.get(MODULE.ID, SETTINGS.GM_APPROVE_SPELL_COPY) && !game.user.isGM) {
        await requestCopyApproval(this.actor, baseClass, uuid, cost, time);
        return;
      }
    }
    const source = isFree ? WIZARD_SPELL_SOURCE.FREE : WIZARD_SPELL_SOURCE.COPIED;
    const learned = await WizardBook.copySpell(this.actor, baseClass, uuid, cost, time, source);
    if (!learned) return;
    this.#state.delete(baseClass);
    this.#invalidateAndReload(this.tabGroups.primary);
  }

  /**
   * Remove a spell from the wizard's spellbook journal.
   * @this {SpellBook}
   * @param {Event} _event - The triggering event
   * @param {HTMLElement} target - The unlearn wrapper or child element
   */
  static async #onUnlearnSpell(_event, target) {
    const wrapper = target.closest('.in-spellbook-wrapper') || target;
    const uuid = wrapper.dataset.uuid;
    const baseClass = this.#resolveClassId(this.tabGroups.primary);
    if (!uuid || !baseClass) return;
    await WizardBook.removeSpellFromSpellbook(this.actor, baseClass, uuid);
    this.#state.delete(baseClass);
    this.#invalidateAndReload(this.tabGroups.primary);
  }

  /**
   * Learn a spell from a scroll item; optionally consumes the scroll.
   * @this {SpellBook}
   * @param {Event} _event - The triggering event
   * @param {HTMLElement} target - The scroll learn button element
   */
  static async #onLearnSpellFromScroll(_event, target) {
    const scrollId = target.dataset.scrollId;
    const baseClass = this.#resolveClassId(this.tabGroups.primary);
    if (!scrollId || !baseClass) return;
    const scrollItem = this.actor.items.get(scrollId);
    if (!scrollItem) return;
    const learned = await WizardBook.learnFromScroll(this.actor, baseClass, scrollItem);
    if (!learned) return;
    this.#state.delete(baseClass);
    this.#invalidateAndReload(this.tabGroups.primary);
  }

  /**
   * Open the spell loadout selector dialog.
   * @this {SpellBook}
   */
  static #onOpenLoadoutDialog() {
    const classId = this.#resolveClassId(this.tabGroups.primary);
    new LoadoutSelector({ actor: this.actor, classIdentifier: classId, parent: this }).render({ force: true, ...detachedRenderOptions(this) });
  }

  /**
   * Bind a right-click ContextMenu to the Loadouts sidebar button that lists saved loadouts for the active class.
   * @param {HTMLElement} button - The loadout sidebar button
   */
  #attachLoadoutQuickSelect(button) {
    if (button.dataset.loadoutMenuBound === '1') return;
    button.dataset.loadoutMenuBound = '1';
    const menu = new foundry.applications.ux.ContextMenu.implementation(button, '[data-action="openLoadoutDialog"]', [], { eventName: 'contextmenu', jQuery: false, fixed: true });
    button.addEventListener(
      'contextmenu',
      () => {
        const classId = this.#resolveClassId(this.tabGroups.primary);
        const loadouts = Loadouts.getLoadouts(this.actor, classId);
        menu.menuItems = loadouts.length
          ? loadouts.map((l) => ({
              name: l.name,
              icon: '<i class="fas fa-check"></i>',
              onClick: async () => {
                await LoadoutSelector.applySpellConfiguration(this.actor, classId, l.spellConfiguration || [], l, { override: game.user.isGM });
                await this.refreshClassTab(classId);
              }
            }))
          : [{ name: 'SPELLBOOK.Loadouts.NoLoadouts', icon: '<i class="fas fa-ban"></i>', onClick: () => {} }];
      },
      { capture: true }
    );
  }

  /**
   * Open the class rules settings dialog.
   * @this {SpellBook}
   * @param {PointerEvent} _event - The triggering event
   * @param {HTMLElement} [target] - The button that was clicked
   */
  static #onOpenSettings(_event, target) {
    if (!game.user.isGM) return;
    const scrollClass = target?.dataset?.scrollClass;
    const dialog = new ClassRules({ actor: this.actor });
    if (scrollClass) dialog.scrollToClass = scrollClass;
    dialog.render({ force: true, ...detachedRenderOptions(this) });
  }

  /**
   * Open the party spell coordinator.
   * @this {SpellBook}
   */
  static #onOpenPartyManager() {
    new PartyCoordinator({ actor: this.actor }).render({ force: true, ...detachedRenderOptions(this) });
  }

  /**
   * Header badge for the Level Up Assist, with a per-class breakdown for the tooltip.
   * @returns {Promise<{tooltip: string}|null>} Badge data, or null when nothing is left to pick
   */
  async #assistBadge() {
    const classes = Object.entries(this.actor.spellcastingClasses ?? {});
    const todos = await Promise.all(classes.map(([classId]) => LevelUpAssist.todo(this.actor, classId)));
    if (!todos.some((todo) => todo.total)) return null;
    const plural = (key, n) => _loc(`${key}.${game.i18n.pluralRules.select(n)}`, { count: n });
    const parts = { cantrip: 'SPELLBOOK.Assist.Count.Cantrip', spell: 'SPELLBOOK.Assist.Count.Prepare', book: 'SPELLBOOK.Assist.Count.Learn', swap: 'SPELLBOOK.Assist.Prompt.Swap' };
    const lines = todos.flatMap((todo, i) => {
      const items = Object.entries(parts)
        .filter(([kind]) => todo[kind] > 0)
        .map(([kind, key]) => plural(key, todo[kind]));
      return items.length ? [`<strong>${foundry.utils.escapeHTML(classes[i][1].name)}</strong>: ${items.join(', ')}`] : [];
    });
    return { tooltip: [`<strong>${_loc('SPELLBOOK.Assist.Badge')}</strong>`, ...lines].join('<br>') };
  }

  /**
   * Open the Level Up Assist for every class with work.
   * @this {SpellBook}
   */
  static #onOpenAssist() {
    LevelUpAssist.open(this.actor, Object.keys(this.actor.spellcastingClasses ?? {}));
  }

  /**
   * GM-only: open the Spell List Manager on the current tab's class list (or subclass list).
   * @this {SpellBook}
   * @returns {Promise<void>} Resolves once the manager (or picker) has been rendered
   */
  static async #onOpenManager() {
    if (!game.user.isGM) return;
    const classId = this.#resolveClassId(this.tabGroups.primary);
    if (!classId) return;
    const rules = RuleSet.getClassRules(this.actor, classId);
    const subclassUuids = rules.customSubclassSpellList || [];
    const all = [...(rules.customSpellList || []), ...subclassUuids].filter(Boolean);
    if (!all.length) {
      ui.notifications.warn('SPELLBOOK.NoListAssigned.Title', { localize: true });
      return;
    }
    const openWith = async (uuid) => {
      const mgr = new SpellListManager();
      await mgr.render({ force: true, ...detachedRenderOptions(this) });
      await mgr.selectSpellList(uuid);
    };
    if (all.length === 1) return openWith(all[0]);
    const options = await Promise.all(
      all.map(async (uuid) => {
        const doc = await fromUuid(uuid);
        const isSubclass = subclassUuids.includes(uuid);
        const label = doc?.name || uuid;
        const group = isSubclass ? _loc('SPELLBOOK.Settings.SubclassSpellLists.Label') : _loc('SPELLBOOK.Settings.SpellLists.Label');
        return `<option value="${foundry.utils.escapeHTML(uuid)}">${foundry.utils.escapeHTML(`${group} — ${label}`)}</option>`;
      })
    );
    const content = `<div class="standard-form"><div class="form-group"><label for="spellbook-list-picker">${_loc('SPELLBOOK.UI.PickListLabel')}</label><div class="form-fields"><select id="spellbook-list-picker" name="uuid">${options.join('')}</select></div></div></div>`;
    const chosen = await foundry.applications.api.DialogV2.prompt({
      window: { title: 'SPELLBOOK.UI.OpenManager', icon: 'fas fa-bars-progress' },
      classes: ['spell-book'],
      position: { width: 420 },
      content,
      ok: { label: _loc('ATLAS.Common.Open'), callback: (_event, button) => button.form.elements.uuid.value },
      renderOptions: detachedRenderOptions(this)
    });
    if (chosen) await openWith(chosen);
  }

  /** @override */
  _getHeaderControls() {
    return [...super._getHeaderControls(), { icon: 'fas fa-bars-progress', label: 'SPELLBOOK.UI.OpenManager', action: 'openManager', visible: () => game.user.isGM }];
  }

  /**
   * Close the spell book.
   * @this {SpellBook}
   */
  static async #onClose() {
    this.element?.classList.add('closing');
    await new Promise((resolve) => setTimeout(resolve, 250));
    await this.close({ animate: false });
  }

  /**
   * Toggle a spell level group's collapsed state.
   * @param {Event} _event - The triggering event
   * @param {HTMLElement} target - The clicked heading element
   */
  static async #onToggleSpellLevel(_event, target) {
    const heading = target.closest('.spell-level-heading') || target;
    const container = heading.closest('.spell-level');
    if (!container) return;
    const isCollapsed = container.classList.toggle('collapsed');
    const icon = heading.querySelector('.collapse-indicator');
    if (icon) {
      icon.classList.toggle('fa-caret-down', !isCollapsed);
      icon.classList.toggle('fa-caret-right', isCollapsed);
    }
    heading.setAttribute('aria-expanded', String(!isCollapsed));
  }

  /**
   * Invalidate cached state for a class and reload its data.
   * @param {string} tabId - The tab id to reload
   * @returns {Promise<void>} Resolves when the class data has been reloaded and rendered
   */
  #invalidateAndReload(tabId) {
    this.#state.delete(tabId);
    SpellDataManager.invalidateClassCache(this.actor, this.#resolveClassId(tabId));
    return this.#loadClassData(tabId);
  }

  /**
   * Re-render a single class tab's spell list, picking up any flag-driven preparation changes.
   * @param {string} classIdentifier - The class tab id
   */
  async refreshClassTab(classIdentifier) {
    this.#pendingChanges.delete(classIdentifier);
    this.#tickOrder.delete(classIdentifier);
    if (!this.#state.get(classIdentifier)?.loaded) return;
    await this.#renderClassResults(classIdentifier);
    this.#renderReceipt(classIdentifier);
  }

  /**
   * Invalidate and reload every class tab opened so far (e.g. after Class Rules changes). Unsaved ticks are kept.
   * @param {object} [options] - Reload options
   * @param {string[]} [options.discard] - Class ids whose unsaved ticks are dropped, because someone else saved their spells
   */
  async reloadAllClasses({ discard = [] } = {}) {
    if (this.#saving) {
      this.#reloadAfterSave = true;
      return;
    }
    this.#keepUnsavedTicks();
    for (const classId of discard) {
      this.#pendingChanges.delete(classId);
      this.#tickOrder.delete(classId);
    }
    SpellDataManager.invalidateCache(this.actor);
    if (this.rendered) await this.#syncTabs();
    const tabIds = [...this.#state.keys()];
    await Promise.all(tabIds.map((tabId) => this.#loadClassData(tabId)));
  }

  /** Rebuild the tab panels when the actor gained or lost a tab, e.g. after Force Wizard Mode was changed. */
  async #syncTabs() {
    const tabIds = Object.keys(this.#prepareTabs('primary'));
    const panels = [...this.element.querySelectorAll('.spell-tab-panel')];
    if (panels.length === tabIds.length && panels.every((panel) => tabIds.includes(panel.dataset.tab))) return;
    for (const panel of panels) {
      const tabId = panel.dataset.tab;
      if (tabIds.includes(tabId)) continue;
      panel.remove();
      this.#state.delete(tabId);
      this.#pendingChanges.delete(tabId);
    }
    if (!tabIds.includes(this.tabGroups.primary)) this.tabGroups.primary = tabIds[0] ?? null;
    // Every panel lists all tabs in its footer, so they are all redrawn; the caller then loads the opened ones again
    if (this.tabGroups.primary) this.#state.set(this.tabGroups.primary, { loaded: false });
    await this.render({ parts: tabIds });
  }

  /** Re-render all loaded class panels using the current Details Customization settings. */
  async refreshDisplay() {
    for (const [tabId, state] of this.#state) {
      if (!state.loaded) continue;
      await this.#renderClassResults(tabId);
    }
  }

  /**
   * Fetch spell data for a class and render the first batch into its panel.
   * @param {string} tabId - The tab id to load
   */
  async #loadClassData(tabId) {
    const panel = this.#getPanelEl(tabId);
    if (!panel) return;
    const baseClass = this.#resolveClassId(tabId);
    const isLearn = this.#isLearnTab(tabId);
    const isGranted = this.#isGrantedTab(tabId);
    const pendingLoad = { loaded: false };
    this.#state.set(tabId, pendingLoad);
    let results = isGranted
      ? this.actor.itemTypes.spell.filter(isGrantedSpell)
      : isLearn
        ? await SpellDataManager.getLearnableSpellsForClass(this.actor, baseClass)
        : await SpellDataManager.getPreparableSpellsForClass(this.actor, baseClass);
    if (isLearn) {
      const maxLevel = SpellDataManager._calculateMaxSpellLevel(this.actor, baseClass);
      const scrollEntries = await scanForScrollSpells(this.actor, maxLevel);
      const spellbook = await WizardBook.getWizardSpellbook(this.actor, baseClass);
      const resultUuids = new Set(results.map((s) => s.uuid));
      const scrollOnly = [];
      for (const entry of scrollEntries) {
        if (spellbook?.includes(entry.spellUuid)) continue;
        if (resultUuids.has(entry.spellUuid)) continue;
        const { spell, scrollId, scrollName } = entry;
        scrollOnly.push({ ...spell.toObject(), uuid: spell.uuid, labels: spell.labels, system: spell.system, isFromScroll: true, scrollId, scrollName });
      }
      if (scrollOnly.length) results = [...scrollOnly, ...results];
    }
    // A newer load of this tab has taken over, or the window closed
    if (this.#state.get(tabId) !== pendingLoad) return;
    this.#state.set(tabId, { allResults: results, loaded: true });
    await this.#addFilterOptions(results);
    await this.#applyFilters(tabId, { preserveScroll: true });
    if (isLearn) await this.#updateWizardCounters(tabId);
    else if (!isGranted) {
      this.#renderReceipt(tabId);
    }
  }

  /**
   * Render the first batch of results for a class into its panel.
   * @param {string} tabId - The tab id whose panel should be populated
   * @param {object} [options] - Render options
   * @param {boolean} [options.preserveScroll] - Restore the list's scroll offset after the rebuild
   */
  async #renderClassResults(tabId, { preserveScroll = false } = {}) {
    const panel = this.#getPanelEl(tabId);
    const state = this.#state.get(tabId);
    if (!panel || !state) return;
    const spinner = panel.querySelector('.results-loading');
    const listEl = panel.querySelector('.spell-list-items');
    if (spinner) spinner.hidden = true;
    if (!state.allResults?.length) {
      listEl?.replaceChildren(this.#buildNoListNotice(tabId));
      return;
    }
    const rc = await this.#buildRenderContext(tabId);
    const groups = this.#isGrantedTab(tabId) ? this.#groupBySource(state.allResults) : this.#groupByLevel(state.allResults);
    const fragment = document.createDocumentFragment();
    const elements = new Map();
    for (const group of groups) {
      if (!group.spells.length) continue;
      const levelHtml = await foundry.applications.handlebars.renderTemplate(TEMPLATES.COMPONENTS.SPELL_LEVEL, { ...group, spells: [] });
      const levelTpl = document.createElement('template');
      levelTpl.innerHTML = levelHtml;
      const levelEl = levelTpl.content.firstElementChild;
      const spellList = levelEl.querySelector('.spell-list');
      const rendered = await Promise.all(group.spells.map((s) => this.#renderResult(s, rc)));
      group.spells.forEach((spell, i) => elements.set(spell, rendered[i]));
      spellList?.append(...rendered);
      fragment.appendChild(levelEl);
    }
    if (this.#state.get(tabId) !== state) return;
    if (spinner) spinner.hidden = true;
    const savedScroll = preserveScroll ? listEl?.scrollTop || 0 : 0;
    listEl?.replaceChildren(fragment);
    state.elements = elements;
    this.#restorePendingChanges(tabId);
    this.#applyResultVisibility(tabId);
    if (savedScroll && listEl) listEl.scrollTop = Math.min(savedScroll, listEl.scrollHeight - listEl.clientHeight);
  }

  /**
   * Filter the rendered spells, then hide the excluded rows and any level group left empty.
   * @param {string} tabId - The tab id whose rendered results should be filtered
   */
  #applyResultVisibility(tabId) {
    const state = this.#state.get(tabId);
    const panel = this.#getPanelEl(tabId);
    if (!state?.elements || !panel) return;
    const visible = new Set(this.#filterResults(state));
    for (const [spell, el] of state.elements) el.hidden = !visible.has(spell);
    for (const levelEl of panel.querySelectorAll('.spell-list-items .spell-level')) levelEl.hidden = !levelEl.querySelector('.spell-list > li:not([hidden])');
  }

  /**
   * Build the "no spell list assigned" notice element shown when a class has no list configured.
   * @param {string} tabId - The class tab id whose missing-list notice should be built
   * @returns {HTMLElement} A <li> notice with a button that opens the Class Rules dialog
   * @private
   */
  #buildNoListNotice(tabId) {
    const classId = this.#resolveClassId(tabId) ?? '';
    const rules = classId ? RuleSet.getClassRules(this.actor, classId) : {};
    const listAssigned = [rules.customSpellList, rules.customSubclassSpellList].some((l) => l?.length > 0);
    const li = document.createElement('li');
    li.className = 'spell-list-notice no-list-notice';
    const className = classId ? (this.actor.classes?.[classId]?.name ?? classId) : '';
    const button = game.user.isGM
      ? `<button type="button" class="action-button" data-action="openSettings" data-scroll-class="${classId}">
        <i class="fas fa-gear" aria-hidden="true"></i>
        <span>${_loc('SPELLBOOK.NoListAssigned.OpenSettings')}</span>
      </button>`
      : '';
    const title = listAssigned ? 'SPELLBOOK.NoListAssigned.SourceHiddenTitle' : 'SPELLBOOK.NoListAssigned.NoticeTitle';
    const why = listAssigned ? 'SPELLBOOK.NoListAssigned.SourceHiddenWhy' : 'SPELLBOOK.NoListAssigned.Why';
    const hint = listAssigned ? 'SPELLBOOK.NoListAssigned.SourceHiddenHint' : game.user.isGM ? 'SPELLBOOK.NoListAssigned.HintGM' : 'SPELLBOOK.NoListAssigned.Hint';
    li.innerHTML = `
      <p><strong>${_loc(title, { class: className })}</strong></p>
      <p>${_loc(why, { class: className })}</p>
      <p>${_loc(hint)}</p>
      ${button}`;
    return li;
  }

  /**
   * Group spells by level for level-grouped rendering.
   * @param {object[]} spells - Flat array of spell documents
   * @returns {Array<{ level: number, levelName: string, spells: object[], isCollapsed: boolean, isWizardContext: boolean, cantripCounter: object }>} Sorted level groups
   */
  #groupByLevel(spells) {
    const groups = new Map();
    const scrollOnly = [];
    for (const spell of spells) {
      if (spell.isFromScroll) {
        scrollOnly.push(spell);
        continue;
      }
      const level = spell.system?.level ?? 0;
      if (!groups.has(level)) groups.set(level, []);
      groups.get(level).push(spell);
    }
    const byLevel = [...groups.entries()]
      .sort(([a], [b]) => a - b)
      .map(([level, levelSpells]) => ({
        level,
        levelName: level === 0 ? _loc('DND5E.SpellLevel0') : CONFIG.DND5E.spellLevels?.[level] || `${_loc('DND5E.SpellLevel')} ${level}`,
        spells: levelSpells.sort((a, b) => a.name.localeCompare(b.name)),
        isCollapsed: false,
        isWizardContext: false,
        cantripCounter: { enabled: false }
      }));
    if (scrollOnly.length) {
      const scrollGroup = {
        level: 'scroll',
        levelName: _loc('SPELLBOOK.Wizard.LearnFromScroll'),
        spells: scrollOnly.sort((a, b) => (a.system?.level ?? 0) - (b.system?.level ?? 0) || a.name.localeCompare(b.name)),
        isCollapsed: false,
        isWizardContext: false,
        cantripCounter: { enabled: false }
      };
      byLevel.unshift(scrollGroup);
    }
    return byLevel;
  }

  /**
   * Group granted spells by the item that granted them, ordered by level within each group.
   * @param {object[]} spells - Granted spell items
   * @returns {object[]} Source groups shaped like level groups
   */
  #groupBySource(spells) {
    const groups = new Map();
    for (const spell of spells) {
      const sourceItem = spell.system.sourceItem;
      if (!groups.has(sourceItem)) {
        const type = sourceItem.slice(0, sourceItem.indexOf(':'));
        const typeLabel = _loc({ feat: 'ATLAS.Common.Feat', race: 'ATLAS.Common.Species' }[type] ?? CONFIG.Item.typeLabels[type] ?? type);
        const name = getSpellSourceDocument(spell, this.actor)?.name ?? sourceItem.slice(sourceItem.indexOf(':') + 1);
        groups.set(sourceItem, { level: sourceItem, levelName: `${typeLabel}: ${name}`, spells: [], isCollapsed: false, isWizardContext: false, cantripCounter: { enabled: false } });
      }
      groups.get(sourceItem).spells.push(spell);
    }
    const bySource = [...groups.values()].sort((a, b) => b.level.localeCompare(a.level) || a.levelName.localeCompare(b.levelName));
    for (const group of bySource) group.spells.sort((a, b) => (a.system.level ?? 0) - (b.system.level ?? 0) || a.name.localeCompare(b.name));
    return bySource;
  }

  /**
   * Describe how a granted spell is cast: its spellcasting ability and casting method, preparation and uses.
   * @param {object} spell - Granted spell item
   * @returns {{ability: string, abilityLabel: string, casting: string}} Display strings for the row badges
   */
  #grantedSpellInfo(spell) {
    const system = spell.system;
    const ability = CONFIG.DND5E.abilities[system.ability];
    const casting = [getConfigLabel(CONFIG.DND5E.spellcasting, system.method)];
    if (system.prepared === CONFIG.DND5E.spellPreparationStates.always.value) casting.push(CONFIG.DND5E.spellPreparationStates.always.label);
    const period = getConfigLabel(CONFIG.DND5E.limitedUsePeriods, system.uses?.recovery?.[0]?.period);
    if (system.uses?.max && period) casting.push(`${system.uses.max}/${_loc(period)}`);
    return {
      ability: ability ? _loc(ability.abbreviation).toUpperCase() : '',
      abilityLabel: ability ? _loc(ability.label) : '',
      casting: casting
        .filter(Boolean)
        .map((label) => _loc(label))
        .join(' · ')
    };
  }

  /**
   * Build the shared render context computed once per batch for a given class tab.
   * @param {string} tabId - The tab id being rendered
   * @returns {Promise<object>} Render context object for `#renderResult`
   */
  async #buildRenderContext(tabId) {
    const isGranted = this.#isGrantedTab(tabId);
    const baseClass = isGranted ? null : this.#resolveClassId(tabId);
    const isLearn = this.#isLearnTab(tabId);
    let scrollSpellMap = null;
    if (isLearn) {
      const maxLevel = SpellDataManager._calculateMaxSpellLevel(this.actor, baseClass);
      const scrollSpells = await scanForScrollSpells(this.actor, maxLevel);
      scrollSpellMap = new Map(scrollSpells.map((s) => [s.spellUuid, s]));
    }
    const wizardSpellbook = isLearn ? await WizardBook.getWizardSpellbook(this.actor, baseClass) : null;
    const wizardbookCache = new Map();
    if (wizardSpellbook) wizardbookCache.set(baseClass, wizardSpellbook);
    const showCost = isLearn && !!baseClass && game.settings.get(MODULE.ID, SETTINGS.DEDUCT_SPELL_LEARNING_COST);
    const costData = showCost ? await this.#buildCostData(baseClass) : null;
    const state = this.#state.get(tabId);
    if (state) state.costData = costData;
    return {
      classId: baseClass,
      isLearn,
      costData,
      batchData: baseClass ? SpellManager.prepareBatchData(this.actor, baseClass) : null,
      userData: await loadUserSpellData(getTargetUserId(this.actor)),
      favoriteSpells: getActorFavoriteSpells(this.actor),
      wizardSpellbook,
      scrollSpellMap,
      enabledElements: getEnabledPlayerElements(),
      appState: {
        wizardbookCache,
        comparisonSpells: this.#comparisonSet
      }
    };
  }

  /**
   * Compute the batch-level affordability numbers shared by every spell in a learn tab.
   * @param {string} classId - The class identifier
   * @returns {Promise<object>} Wealth, remaining free spells, and the class cost multiplier
   */
  async #buildCostData(classId) {
    return {
      wealth: WizardBook.getTotalWealth(this.actor),
      freeRemaining: await WizardBook.getRemainingFreeSpells(this.actor, classId),
      multiplier: RuleSet.getClassRule(this.actor, classId, CLASS_RULE_NAMES.SPELL_LEARNING_COST_MULTIPLIER, WIZARD_DEFAULTS.SPELL_LEARNING_COST_MULTIPLIER)
    };
  }

  /**
   * Derive one spell's copying cost and affordability from batch cost data.
   * @param {object} spell - The spell document
   * @param {object} costData - Batch data from `#buildCostData`
   * @returns {{ cost: number, isFree: boolean, affordable: boolean, shortfall: number }} Cost state for the spell
   */
  #getSpellCost(spell, costData) {
    const level = spell.system?.level ?? 0;
    const isFree = level === 0 || costData.freeRemaining > 0;
    const cost = isFree ? 0 : level * costData.multiplier;
    const affordable = isFree || WizardBook.canAfford(this.actor, cost);
    return { cost, isFree, affordable, shortfall: affordable ? 0 : Math.ceil(cost - costData.wealth) };
  }

  /**
   * Render a single spell item as a DOM element using the spell-item partial.
   * @param {object} spell - Spell document from the class spell list
   * @param {object} rc - Shared render context from `#buildRenderContext`
   * @returns {Promise<HTMLElement>} The rendered `<li>` spell item element
   */
  async #renderResult(spell, rc) {
    const { batchData, userData, favoriteSpells, wizardSpellbook, scrollSpellMap, classId: baseClass, isLearn, enabledElements, appState, costData } = rc;
    const spellUuid = spell.uuid;
    spell.favorited = !!findActorSpellByUuid(spellUuid, this.actor, favoriteSpells);
    spell.hasNotes = !!userData?.[spellUuid]?.notes;
    const enriched = enrichSingleSpell(spell, this.actor, enabledElements, appState);
    try {
      enriched.enrichedIcon = createSpellIconLink(spell);
    } catch {
      enriched.enrichedIcon = `<img src="${spell.img || 'icons/svg/book.svg'}" class="spell-icon" alt="${spell.name}" width="32" height="32" loading="lazy">`;
    }
    let status = batchData ? SpellManager.getSpellPreparationStatus(this.actor, spell, baseClass, batchData) : { prepared: false, disabled: true, disabledReason: '' };
    const props = spell.system?.properties;
    const isRitual = spell.system?.components?.ritual || (props instanceof Set ? props.has('ritual') : Array.isArray(props) ? props.includes('ritual') : false);
    const prepId = `${baseClass}-${spellUuid}`.replaceAll('.', '-').replaceAll(':', '-');
    const tags = [];
    let crossClass = false;
    const canonical = spell._stats?.compendiumSource || spell.flags?.core?.sourceId || spellUuid;
    const owned = batchData?.ownedSpellsMap?.get(spellUuid) || batchData?.ownedSpellsMap?.get(canonical);
    const otherClass = batchData?.preparedByOtherClassMap?.get(spellUuid);
    if (otherClass) {
      crossClass = true;
      const otherClassName = this.actor.spellcastingClasses?.[otherClass]?.name || otherClass;
      tags.push({ cssClass: 'cross-class', icon: 'fas fa-right-left', tooltip: _loc('SPELLBOOK.Preparation.PreparedByClass', { class: otherClassName }) });
    }
    if (owned) {
      const alwaysPrepared = owned.find((o) => o.prepared === 2);
      if (alwaysPrepared) {
        const sourceDoc = getSpellSourceDocument(alwaysPrepared.item, this.actor);
        const tooltip = sourceDoc?.name ? _loc('SPELLBOOK.Preparation.GrantedBy', { source: sourceDoc.name }) : '';
        tags.push({ cssClass: 'always-prepared', icon: 'fas fa-certificate', tooltip });
      }
      const granted = owned.find((o) => o.item?.flags?.dnd5e?.cachedFor);
      if (granted && !alwaysPrepared) {
        const grantingItem = fromUuidSync(granted.item.flags.dnd5e.cachedFor, { relative: this.actor, strict: false })?.item;
        tags.push({ cssClass: 'granted', icon: 'fas fa-hand-sparkles', tooltip: grantingItem ? _loc('SPELLBOOK.Preparation.GrantedBy', { source: grantingItem.name }) : '' });
      }
      const pact = owned.find((o) => o.method === 'pact');
      if (pact) {
        tags.push({ cssClass: 'pact', icon: 'fas fa-handshake-simple', tooltip: _loc('DND5E.PactMagic') });
      }
      if (!status.prepared) {
        const regularlyPrepared = owned.find((o) => o.prepared === 1 && (o.classIdentifier === baseClass || !o.classIdentifier));
        if (regularlyPrepared) status.prepared = true;
      }
    }
    if (isRitual) tags.push({ cssClass: 'ritual', icon: 'fas fa-book-open', tooltip: _loc('SPELLBOOK.Preparation.RitualTooltip') });
    enriched.tags = tags.length ? tags : undefined;
    if (status.prepared && !enriched.cssClasses.includes('prepared-spell')) enriched.cssClasses += ' prepared-spell';
    let wizardAction;
    if (isLearn) {
      const inSpellbook = wizardSpellbook?.includes(spellUuid) ?? false;
      const fromScroll = !!spell.isFromScroll;
      const scrollEntry = fromScroll ? { scrollId: spell.scrollId, scrollName: spell.scrollName } : !inSpellbook ? scrollSpellMap?.get(spellUuid) : null;
      const source = inSpellbook ? WizardBook.getSpellLearningSource(this.actor, baseClass, spellUuid) : null;
      const labelKey = source ? WizardBook.getLearnedLabelKey(source) : null;
      wizardAction = {
        inSpellbook,
        canLearn: !inSpellbook && !scrollEntry,
        isFromScroll: !!scrollEntry,
        scrollId: scrollEntry?.scrollId,
        uuid: spellUuid,
        ariaLabel: spell.name,
        learningSource: source,
        learningSourceLabel: labelKey ? _loc(labelKey) : ''
      };
      if (costData && wizardAction.canLearn) {
        const { cost, isFree, affordable, shortfall } = this.#getSpellCost(spell, costData);
        wizardAction.isFree = isFree;
        wizardAction.unaffordable = !affordable;
        wizardAction.costLabel = isFree ? _loc('SPELLBOOK.Wizard.SpellCopyFree') : _loc('SPELLBOOK.Wizard.SpellCopyCost', { cost });
        wizardAction.costTooltip = affordable ? '' : _loc('SPELLBOOK.Wizard.CannotAfford', { shortfall });
      }
    }

    const context = {
      spell: {
        ...enriched,
        compendiumUuid: spellUuid,
        wizardAction,
        grantedInfo: isGrantedSpell(spell) ? this.#grantedSpellInfo(spell) : null,
        preparation: {
          identifier: prepId,
          prepared: status.prepared,
          disabled: status.disabled,
          disabledReason: status.disabledReason || '',
          ariaLabel: spell.name,
          classIdentifier: baseClass,
          isRitual,
          crossClass
        }
      },
      isWizardContext: isLearn
    };
    const html = await foundry.applications.handlebars.renderTemplate(TEMPLATES.COMPONENTS.SPELL_ITEM, context);
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    return tpl.content.firstElementChild;
  }

  /**
   * Add a loaded tab's schools, casting times and sources to the filter dropdowns, rendering the sidebar filters on the first call.
   * @param {object[]} spells - The tab's loaded spells
   */
  async #addFilterOptions(spells) {
    if (!this.element) return;
    const found = SpellBook.#extractFilterOptions(spells);
    if (!this.#filterOptions) {
      this.#filterOptions = found;
      await this.#renderSidebarFilters();
      return;
    }
    for (const [key, name] of [
      ['schools', 'filter-school'],
      ['activationTypes', 'filter-castingTime'],
      ['sources', 'filter-source']
    ]) {
      const known = new Set(this.#filterOptions[key].map(([value]) => value));
      const select = this.element.querySelector(`select[name="${name}"]`);
      for (const [value, label] of found[key]) {
        if (known.has(value)) continue;
        this.#filterOptions[key].push([value, label]);
        select?.append(new Option(label, value));
      }
    }
  }

  /**
   * Extract unique filter dropdown values from a set of spells.
   * @param {object[]} spells - Spells to read
   * @returns {{ schools: Array, activationTypes: Array, sources: Array, damageTypes: Array, conditions: Array }} Sorted filter option arrays
   */
  static #extractFilterOptions(spells) {
    const schools = new Map();
    const activationTypes = new Map();
    const sources = new Map();
    for (const spell of spells) {
      const school = spell.system?.school;
      if (school && !schools.has(school)) schools.set(school, getConfigLabel(CONFIG.DND5E.spellSchools, school));
      const activation = spell.system?.activation?.type;
      if (activation && !activationTypes.has(activation)) activationTypes.set(activation, getConfigLabel(CONFIG.DND5E.abilityActivationTypes, activation) || activation);
      const source = spell.system?.source?.book;
      if (source && !sources.has(source)) sources.set(source, source);
    }
    const sortByLabel = ([, a], [, b]) => a.localeCompare(b, game.i18n.lang);
    const levels = [];
    for (let i = 0; i <= 9; i++) levels.push([String(i), i === 0 ? _loc('DND5E.SpellLevel0') : CONFIG.DND5E.spellLevels?.[i] || `${_loc('DND5E.SpellLevel')} ${i}`]);
    return {
      levels,
      schools: [...schools.entries()].sort(sortByLabel),
      activationTypes: [...activationTypes.entries()].sort(sortByLabel),
      sources: [...sources.entries()].sort(sortByLabel),
      damageTypes: Object.keys(CONFIG.DND5E.damageTypes ?? {})
        .map((k) => [k, getConfigLabel(CONFIG.DND5E.damageTypes, k) || k])
        .sort(sortByLabel),
      conditions: Object.keys(CONFIG.DND5E.conditionTypes ?? {})
        .map((k) => [k, getConfigLabel(CONFIG.DND5E.conditionTypes, k) || k])
        .sort(sortByLabel),
      targets: Object.keys(CONFIG.DND5E.spellTargetTypes ?? CONFIG.DND5E.targetTypes ?? {})
        .map((k) => [k, getConfigLabel(CONFIG.DND5E.spellTargetTypes ?? CONFIG.DND5E.targetTypes, k) || k])
        .sort(sortByLabel)
    };
  }

  /**
   * Render filter dropdown controls into the sidebar's filter section.
   */
  async #renderSidebarFilters() {
    const container = this.element?.querySelector('.sidebar-filter-section');
    if (!container || !this.#filterOptions) return;
    const allLabel = _loc('ATLAS.Common.All');
    const yesNo = [
      { value: '', label: allLabel },
      { value: 'yes', label: _loc('ATLAS.Common.Yes') },
      { value: 'no', label: _loc('ATLAS.Common.No') }
    ];
    const makeOpts = (entries) => [{ value: '', label: allLabel }, ...entries.map(([value, label]) => ({ value, label }))];
    const useMetric = dnd5e.utils.defaultUnits('length') === 'm';
    const rangeUnit = useMetric ? _loc('DND5E.DistM') : _loc('DND5E.DistFt');
    const selects = [
      { name: 'filter-school', id: 'filter-school', label: 'DND5E.School', ariaLabel: 'DND5E.School', type: 'select', options: makeOpts(this.#filterOptions.schools) },
      { name: 'filter-castingTime', id: 'filter-castingTime', label: 'DND5E.SpellCastTime', ariaLabel: 'DND5E.SpellCastTime', type: 'select', options: makeOpts(this.#filterOptions.activationTypes) },
      { name: 'filter-target', id: 'filter-target', label: 'ATLAS.Common.Target', ariaLabel: 'ATLAS.Common.Target', type: 'select', options: makeOpts(this.#filterOptions.targets) },
      { name: 'filter-damageType', id: 'filter-damageType', label: 'DND5E.DamageType', ariaLabel: 'DND5E.DamageType', type: 'select', options: makeOpts(this.#filterOptions.damageTypes) },
      {
        name: 'filter-condition',
        id: 'filter-condition',
        label: 'SPELLBOOK.Filters.Condition',
        ariaLabel: 'SPELLBOOK.Filters.Condition',
        type: 'select',
        options: makeOpts(this.#filterOptions.conditions)
      },
      { name: 'filter-requiresSave', id: 'filter-requiresSave', label: 'SPELLBOOK.Filters.RequiresSave', ariaLabel: 'SPELLBOOK.Filters.RequiresSave', type: 'select', options: yesNo },
      { name: 'filter-source', id: 'filter-source', label: 'ATLAS.Common.Source', ariaLabel: 'ATLAS.Common.Source', type: 'select', options: makeOpts(this.#filterOptions.sources) }
    ];
    const selectsHtml = (await Promise.all(selects.map((c) => foundry.applications.handlebars.renderTemplate(TEMPLATES.COMPONENTS.FILTER_ITEM, c)))).join('');
    const levelMin = _loc('ATLAS.Common.Min');
    const levelMax = _loc('ATLAS.Common.Max');
    const levelRangeHtml = `
      <div class="filter-range-group">
        <label>${_loc('DND5E.SpellLevel')}</label>
        <div class="range-inputs">
          <input type="number" name="filter-min-level" min="0" max="9" step="1" placeholder="${levelMin}" aria-label="${_loc('SPELLBOOK.Filters.LevelMinLabel')}">
          <input type="number" name="filter-max-level" min="0" max="9" step="1" placeholder="${levelMax}" aria-label="${_loc('SPELLBOOK.Filters.LevelMaxLabel')}">
        </div>
      </div>`;
    const rangeHtml = `
      <div class="filter-range-group">
        <label>${_loc('DND5E.Range')} (${rangeUnit})</label>
        <div class="range-inputs">
          <input type="number" name="filter-min-range" min="0" step="5" placeholder="${levelMin}" aria-label="${_loc('SPELLBOOK.Filters.RangeMinLabel')}">
          <input type="number" name="filter-max-range" min="0" step="5" placeholder="${levelMax}" aria-label="${_loc('SPELLBOOK.Filters.RangeMaxLabel')}">
        </div>
      </div>`;
    const prop = (key, label) =>
      `<button type="button" class="prop-toggle" data-filter-prop="${key}" data-state="ignore">
        <span class="prop-indicator" aria-hidden="true"></span>
        <span class="prop-label">${label}</span>
      </button>`;
    const propHtml = `
      <fieldset class="filter-properties">
        <legend>${_loc('ATLAS.Common.Properties')}</legend>
        ${prop('vocal', _loc('DND5E.ComponentVerbal'))}
        ${prop('somatic', _loc('DND5E.ComponentSomatic'))}
        ${prop('material', _loc('DND5E.ComponentMaterial'))}
        ${prop('concentration', _loc('DND5E.Concentration'))}
        ${prop('ritual', _loc('DND5E.Ritual'))}
      </fieldset>`;
    const affordableHtml = game.settings.get(MODULE.ID, SETTINGS.DEDUCT_SPELL_LEARNING_COST)
      ? `<label><input type="checkbox" name="filter-affordable"> ${_loc('SPELLBOOK.Filters.AffordableOnly')}</label>`
      : '';
    const togglesHtml = `
      <div class="filter-toggles">
        <label><input type="checkbox" name="filter-material-costly"> ${_loc('SPELLBOOK.Filters.MaterialCostly')}</label>
        <label><input type="checkbox" name="filter-prepared"> ${_loc('SPELLBOOK.Filters.PreparedOnly')}</label>
        <label><input type="checkbox" name="filter-favorited"> ${_loc('SPELLBOOK.Filters.FavoritesOnly')}</label>
        ${affordableHtml}
      </div>`;
    container.innerHTML = levelRangeHtml + selectsHtml + rangeHtml + propHtml + togglesHtml;
    for (const btn of container.querySelectorAll('.prop-toggle')) {
      btn.addEventListener('click', () => this.#cyclePropertyToggle(btn, 1));
      btn.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        this.#cyclePropertyToggle(btn, -1);
      });
    }
    container.addEventListener('change', () => this.#applyFiltersForActive());
  }

  /**
   * Cycle a property toggle through three states: ignore → include → exclude → ignore.
   * @param {HTMLElement} btn - The button element with data-filter-prop
   * @param {1|-1} [direction] - 1 cycles forward, -1 cycles backward
   */
  #cyclePropertyToggle(btn, direction = 1) {
    const order = ['ignore', 'include', 'exclude'];
    const idx = order.indexOf(btn.dataset.state);
    btn.dataset.state = order[(idx + direction + order.length) % order.length];
    btn.dispatchEvent(new Event('change', { bubbles: true }));
  }

  /** Apply filters to the currently-active class panel (called from the debounced search input). */
  #applyFiltersForActive() {
    if (this.tabGroups.primary) this.#applyFilters(this.tabGroups.primary);
  }

  /**
   * Apply the search query and filters to a class tab, rendering its rows first when needed.
   * @param {string} tabId - The tab id whose filters should be applied
   * @param {object} [options] - Filter options
   * @param {boolean} [options.preserveScroll] - Rebuild the rows and keep the current scroll offset (reload, not a filter change)
   * @returns {Promise<void>} Resolves once the panel is up to date
   */
  async #applyFilters(tabId, { preserveScroll = false } = {}) {
    const state = this.#state.get(tabId);
    if (!state?.loaded) return;
    if (preserveScroll || !state.elements) return this.#renderClassResults(tabId, { preserveScroll });
    this.#applyResultVisibility(tabId);
    const listEl = this.#getPanelEl(tabId)?.querySelector('.spell-list-items');
    if (listEl) listEl.scrollTop = 0;
  }

  /**
   * Filter a tab's spells by the search query and sidebar filters. Reads the rendered rows, so call it after they are in place.
   * @param {object} state - The tab's runtime state
   * @returns {object[]} The spells to show
   */
  #filterResults(state) {
    const sidebar = this.element?.querySelector('.spell-book-sidebar');
    if (!sidebar) return state.allResults;
    const query = sidebar.querySelector('[name="filter-name"]')?.value?.trim() || '';
    const filterState = getFilterState(sidebar.querySelector('.sidebar-filter-section'));
    const nameQuery = query.toLowerCase();
    const getFilterData = (spell) => {
      if (!spell._filterData) spell._filterData = extractSpellFilterData(spell);
      return spell._filterData;
    };
    const hasProp = (spell, key) => (Array.isArray(spell.system?.properties) ? spell.system.properties.includes(key) : !!spell.system?.properties?.has?.(key));
    const minLevel = filterState.minLevel !== '' ? Number(filterState.minLevel) : null;
    const maxLevel = filterState.maxLevel !== '' ? Number(filterState.maxLevel) : null;
    const minRange = filterState.minRange !== '' ? Number(filterState.minRange) : null;
    const maxRange = filterState.maxRange !== '' ? Number(filterState.maxRange) : null;
    return state.allResults.filter((spell) => {
      if (nameQuery && !spell.name.toLowerCase().includes(nameQuery)) return false;
      const level = spell.system?.level ?? 0;
      if (minLevel !== null && level < minLevel) return false;
      if (maxLevel !== null && level > maxLevel) return false;
      if (filterState.school && spell.system?.school !== filterState.school) return false;
      if (filterState.castingTime && spell.system?.activation?.type !== filterState.castingTime) return false;
      if (filterState.source && spell.system?.source?.book !== filterState.source) return false;
      if (filterState.properties) {
        for (const [p, mode] of Object.entries(filterState.properties)) {
          const has = hasProp(spell, p);
          if (mode === 'include' && !has) return false;
          if (mode === 'exclude' && has) return false;
        }
      }
      if (filterState.materialCostly && !getFilterData(spell).materialComponents?.hasCostlyMaterials) return false;
      if (filterState.target && getFilterData(spell).target.affectsType !== filterState.target) return false;
      if (filterState.damageType && !getFilterData(spell).damageTypes.includes(filterState.damageType)) return false;
      if (filterState.condition && !getFilterData(spell).conditions.includes(filterState.condition)) return false;
      if (filterState.requiresSave === 'yes' && !getFilterData(spell).requiresSave) return false;
      if (filterState.requiresSave === 'no' && getFilterData(spell).requiresSave) return false;
      if (minRange !== null || maxRange !== null) {
        const r = getFilterData(spell).range?.value ?? 0;
        if (minRange !== null && r < minRange) return false;
        if (maxRange !== null && r > maxRange) return false;
      }
      const el = state.elements.get(spell);
      // Learn and Granted rows have no preparation checkbox, so Prepared Only leaves them alone
      if (filterState.prepared && el?.querySelector('input[type="checkbox"][data-uuid]')?.checked === false) return false;
      if (filterState.favorited && !(el?.querySelector('.spell-favorite-toggle')?.classList.contains('favorited') ?? spell.favorited)) return false;
      if (filterState.affordable && state.costData && !this.#getSpellCost(spell, state.costData).affordable) return false;
      return true;
    });
  }

  /**
   * Form handler — no-op since submitOnChange is false. Save is via the save button.
   * @this {SpellBook}
   */
  static async formHandler() {}

  /**
   * Reset filters (click) or reset filters + uncheck all preparation boxes (shift-click).
   * @this {SpellBook}
   * @param {PointerEvent} event - The click event
   */
  static #onResetState(event) {
    const sidebar = this.element.querySelector('.spell-book-sidebar');
    const nameInput = sidebar?.querySelector('[name="filter-name"]');
    if (nameInput) nameInput.value = '';
    const filterSection = sidebar?.querySelector('.sidebar-filter-section');
    if (filterSection) {
      for (const select of filterSection.querySelectorAll('select')) select.value = '';
      for (const cb of filterSection.querySelectorAll('input[type="checkbox"]')) cb.checked = false;
      for (const btn of filterSection.querySelectorAll('.prop-toggle')) btn.dataset.state = 'ignore';
      for (const input of filterSection.querySelectorAll('input[type="text"], input[type="number"]')) input.value = '';
    }
    if (event.shiftKey) {
      for (const tabId of this.#state.keys()) {
        if (this.#isLearnTab(tabId) || this.#isGrantedTab(tabId)) continue;
        const panel = this.#getPanelEl(tabId);
        const pending = this.#pendingChanges.get(tabId) ?? new Map();
        for (const cb of panel?.querySelectorAll('input[type="checkbox"][data-uuid]:not(:disabled)') ?? []) {
          pending.set(cb.dataset.uuid, false);
        }
        if (pending.size) this.#pendingChanges.set(tabId, pending);
        this.#restorePendingChanges(tabId);
      }
    }
    this.#applyFiltersForActive();
    if (event.shiftKey) {
      for (const tabId of this.#state.keys()) {
        if (this.#isLearnTab(tabId) || this.#isGrantedTab(tabId)) continue;
        this.#renderReceipt(tabId);
      }
    }
  }

  /**
   * Action handler: collect pending changes across tabs and persist the prepared spell selection.
   * @this {SpellBook}
   * @param {Event} _event - Triggering event (unused)
   * @param {HTMLElement} _target - Action button (unused)
   */
  static async #onSaveSpells(_event, _target) {
    if (this.#saving) return;
    this.#saving = true;
    try {
      await this.#saveSpells();
    } finally {
      this.#saving = false;
    }
    if (!this.#reloadAfterSave) return;
    this.#reloadAfterSave = false;
    await this.reloadAllClasses();
  }

  /**
   * Collect checkbox state per class and save it through the referee.
   * @private
   */
  async #saveSpells() {
    for (const [tabId] of this.#pendingChanges) {
      if (tabId === this.tabGroups.primary) continue;
      this.#restorePendingChanges(tabId);
    }
    const spellDataByClass = {};
    for (const cb of this.element.querySelectorAll('input[type="checkbox"][data-class-identifier]')) {
      const uuid = cb.dataset.uuid;
      if (!uuid) continue;
      const classId = cb.dataset.classIdentifier;
      if (!spellDataByClass[classId]) spellDataByClass[classId] = {};
      const key = buildClassSpellKey(classId, uuid);
      spellDataByClass[classId][key] = {
        uuid,
        isPrepared: cb.checked,
        wasPrepared: cb.dataset.wasPrepared === 'true',
        spellLevel: parseInt(cb.closest('li')?.dataset.spellLevel ?? cb.closest('.spell-level')?.dataset.level ?? '0', 10),
        name: cb.dataset.name || '',
        isRitual: cb.dataset.ritual === 'true'
      };
    }
    const classChanges = {};
    const blocked = new Map();
    for (const [classId, classSpellData] of Object.entries(spellDataByClass)) {
      const ritualMode = RuleSet.getClassRule(this.actor, classId, CLASS_RULE_NAMES.RITUAL_CASTING, RITUAL_CASTING_MODES.NONE);
      if (ritualMode === RITUAL_CASTING_MODES.ALWAYS) {
        const wizardClasses = ClassManager.getWizardEnabledClasses(this.actor);
        if (wizardClasses.some((w) => w.identifier === classId)) {
          const spellbook = await WizardBook.getWizardSpellbook(this.actor, classId);
          for (const spellUuid of spellbook) {
            const key = buildClassSpellKey(classId, spellUuid);
            if (classSpellData[key]) continue;
            const spell = fromUuidSync(spellUuid);
            if (!spell || spell.system?.level === 0) continue;
            const p = spell.system?.properties;
            const isRitual = spell.system?.components?.ritual || (p instanceof Set ? p.has('ritual') : Array.isArray(p) ? p.includes('ritual') : false);
            if (!isRitual) continue;
            classSpellData[key] = { uuid: spellUuid, isPrepared: false, wasPrepared: false, spellLevel: spell.system?.level ?? 1, name: spell.name || '', isRitual: true };
          }
        }
      }
      const result = await SpellManager.saveClassSpecificPreparedSpells(this.actor, classId, classSpellData, { override: game.user.isGM, report: false });
      if (result.blocked) {
        blocked.set(classId, result.receipt);
        continue;
      }
      classChanges[classId] = SpellManager.reportEntry(this.actor, classId, result.changes, result.receipt);
      if (ritualMode !== RITUAL_CASTING_MODES.ALWAYS) {
        const ritualSpells = this.actor.itemTypes.spell.filter(
          (s) => s.system?.method === 'ritual' && ClassManager.getSpellClassIdentifier(s) === classId && s.flags?.[MODULE.ID]?.isModuleRitual === true
        );
        let idsToRemove;
        if (ritualMode === RITUAL_CASTING_MODES.PREPARED) {
          idsToRemove = ritualSpells
            .filter((r) => {
              const src = r._stats?.compendiumSource || r.uuid;
              return !this.actor.itemTypes.spell.some((s) => s.id !== r.id && (s._stats?.compendiumSource === src || s.uuid === src) && s.system?.prepared >= 1 && s.system?.method !== 'ritual');
            })
            .map((s) => s.id);
        } else {
          idsToRemove = ritualSpells.map((s) => s.id);
        }
        if (idsToRemove?.length) await this.actor.deleteEmbeddedDocuments('Item', idsToRemove);
      }
    }
    for (const tabId of [...this.#pendingChanges.keys()]) if (!blocked.has(this.#resolveClassId(tabId))) this.#pendingChanges.delete(tabId);
    if (Object.keys(classChanges).length) await SpellManager.sendNotification({ actor: this.actor, classChanges });
    if (blocked.size < Object.keys(spellDataByClass).length) {
      await refreshChrisPremades(this.actor);
      ui.notifications.info('SPELLBOOK.UI.ChangesSaved', { localize: true });
    }
    for (const cb of this.element.querySelectorAll('input[type="checkbox"][data-uuid]')) if (!blocked.has(cb.dataset.classIdentifier)) cb.dataset.wasPrepared = String(cb.checked);
    for (const receipt of blocked.values()) SpellManager.notifyBlocked(receipt);
    for (const tabId of this.#state.keys()) this.#renderReceipt(tabId);
  }

  /**
   * Proposed prepared keys for a class tab.
   * @param {string} tabId - The prep-mode tab id
   * @returns {Set<string>} Class spell keys
   */
  #buildProposal(tabId) {
    const classId = this.#resolveClassId(tabId);
    const ticked = this.#tickOrder.get(tabId) ?? [];
    const uuids = this.getCurrentPreparedUuids(tabId).sort((a, b) => ticked.indexOf(a) - ticked.indexOf(b));
    return new Set(uuids.map((uuid) => buildClassSpellKey(classId, uuid)));
  }

  /**
   * Evaluate a class tab's proposal and render the receipt.
   * @param {string} tabId - The prep-mode tab id
   * @returns {Promise<void>}
   */
  async #renderReceipt(tabId) {
    const panel = this.#getPanelEl(tabId);
    const classId = this.#resolveClassId(tabId);
    if (!panel || !classId || this.#isLearnTab(tabId) || this.#isGrantedTab(tabId)) return;
    const seq = (this.#receiptSeq.get(tabId) ?? 0) + 1;
    this.#receiptSeq.set(tabId, seq);
    const keys = this.#buildProposal(tabId);
    const receipt = await SpellManager.review(this.actor, classId, keys);
    if (this.#receiptSeq.get(tabId) !== seq) return;
    this.#receipts.set(tabId, receipt);
    const off = receipt.mode === ENFORCEMENT_MODES.OFF;
    const counter = (selector, kind, key) => {
      const el = panel.querySelector(selector);
      if (!el) return;
      const current = receipt.counts[kind] ?? 0;
      const max = receipt.caps[kind] ?? 0;
      el.textContent = _loc(key, { current, max });
      el.classList.toggle('at-max', max > 0 && current >= max);
      el.classList.toggle('over-max', max > 0 && current > max);
    };
    counter('.cantrip-count', 'cantrip', 'SPELLBOOK.Cantrips.Counter');
    counter('.prep-count', 'spell', 'SPELLBOOK.Preparation.Counter');
    for (const el of panel.querySelectorAll('.spell-item.violation, .spell-item.referee-add, .spell-item.referee-drop')) {
      el.classList.remove('violation', 'referee-add', 'referee-drop');
      delete el.dataset.reason;
      const title = el.querySelector('.spell-title-text');
      if (title) delete title.dataset.reason;
    }
    const row = (key) => panel.querySelector(`input[type="checkbox"][data-uuid="${CSS.escape(parseClassSpellKey(key).spellUuid)}"]`)?.closest('.spell-item');
    for (const key of receipt.adds) row(key)?.classList.add('referee-add');
    for (const key of receipt.drops) row(key)?.classList.add('referee-drop');
    const footerWarnings = [];
    if (!off) {
      for (const violation of receipt.violations) {
        const reason = SpellManager.describeViolation(violation);
        if (!violation.key) {
          footerWarnings.push(reason);
          continue;
        }
        const rowReason = violation.code === VIOLATIONS.OVER_CAP ? _loc('SPELLBOOK.Referee.Violation.OVER_CAP_ROW') : reason;
        const el = row(violation.key);
        if (!el) continue;
        el.classList.add('violation');
        el.dataset.reason = el.dataset.reason ? `${el.dataset.reason} ${rowReason}` : rowReason;
        const title = el.querySelector('.spell-title-text');
        if (title) title.dataset.reason = el.dataset.reason;
      }
    }
    const footer = panel.querySelector('.preparation-footer');
    if (footer) {
      footer.classList.toggle('referee-warning', footerWarnings.length > 0);
      if (footerWarnings.length) footer.dataset.tooltip = footerWarnings.join('<br>');
      else delete footer.dataset.tooltip;
    }
    const request = panel.querySelector('[data-action="requestPrepApproval"]');
    if (request) request.hidden = receipt.ok || receipt.mode !== ENFORCEMENT_MODES.BLOCK || game.user.isGM;
    this.#renderSaveIssues();
  }

  /** Show the total number of rule issues across loaded class tabs on the Save button. */
  #renderSaveIssues() {
    const save = this.element?.querySelector('[data-action="saveSpells"]');
    if (!save) return;
    let issues = 0;
    for (const receipt of this.#receipts.values()) if (receipt.mode !== ENFORCEMENT_MODES.OFF) issues += receipt.violations.filter((v) => !v.warning).length;
    save.classList.toggle('has-issues', issues > 0);
    if (issues) save.dataset.issues = issues;
    else delete save.dataset.issues;
    save.dataset.tooltip = issues ? _loc(`SPELLBOOK.Referee.SaveIssues.${game.i18n.pluralRules.select(issues)}`, { count: issues }) : _loc('ATLAS.Common.Save');
  }

  /**
   * Whisper the GMs the active class's blocked proposal.
   * @this {SpellBook}
   * @param {Event} _event - Triggering event (unused)
   * @param {HTMLElement} target - The request button
   */
  static async #onRequestPrepApproval(_event, target) {
    const tabId = target.closest('.tab[data-tab]')?.dataset.tab ?? this.tabGroups.primary;
    await this.#renderReceipt(tabId);
    const receipt = this.#receipts.get(tabId);
    if (!receipt || receipt.ok) return;
    await requestPrepApproval(this.actor, this.#resolveClassId(tabId), this.getCurrentPreparedUuids(tabId), receipt);
  }

  /**
   * Update the wizard learn-tab counters header (total/max spells, free spells remaining).
   * @param {string} tabId - The learn-mode tab id
   */
  async #updateWizardCounters(tabId) {
    const panel = this.#getPanelEl(tabId);
    const baseClass = this.#resolveClassId(tabId);
    if (!panel || !baseClass) return;
    const counters = await SpellDataManager.getWizardCounters(this.actor, baseClass);
    const totalEl = panel.querySelector('.wizard-total-count');
    const freeEl = panel.querySelector('.wizard-free-count');
    const walletEl = panel.querySelector('.wizard-wallet');
    if (totalEl) totalEl.textContent = _loc('SPELLBOOK.Preparation.Counter', { current: counters.total, max: counters.max });
    if (freeEl) freeEl.textContent = _loc('SPELLBOOK.Wizard.FreeCounter', { count: counters.freeRemaining });
    if (walletEl) {
      const showWallet = game.settings.get(MODULE.ID, SETTINGS.DEDUCT_SPELL_LEARNING_COST);
      walletEl.textContent = showWallet ? _loc('SPELLBOOK.Wizard.WalletTotal', { amount: WizardBook.getTotalWealth(this.actor).toFixed(2) }) : '';
    }
  }
}
