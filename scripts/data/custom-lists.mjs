import { FLAGS, FOLDER_TYPES, LIST_KINDS, MODULE, PACK, SETTINGS, SOURCE_PREFIXES, SPELL_LIST_TYPES } from '../constants.mjs';
import { formatSpellCount } from './helpers.mjs';
import { ensureListRegistered } from './spell-list-registry.mjs';

/** @type {Object<string, string>} Source labels shown in place of the pack title for custom pack list kinds */
const KIND_SOURCE_LABELS = {
  [LIST_KINDS.CUSTOM]: 'ATLAS.Common.Custom',
  [LIST_KINDS.MERGED]: 'SPELLBOOK.Manager.ListKind.Merged',
  [LIST_KINDS.DUPLICATE]: 'SPELLBOOK.Manager.ListKind.Modified'
};

/**
 * Create a new spell list in the custom pack.
 * @param {string} name - Display name for the spell list
 * @param {string} identifier - Class/type identifier (lowercased)
 * @param {string} type - List type ('class', 'subclass', or 'other')
 * @returns {Promise<object|null>} The created spell list page or null
 */
export async function createNewSpellList(name, identifier, type) {
  const folder = await getOrCreateSpellListFolder(FOLDER_TYPES.CUSTOM);
  const ownership = { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.LIMITED, [game.user.id]: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER };
  const journal = await JournalEntry.create(
    {
      name,
      folder: folder?.id,
      ownership,
      pages: [
        {
          name,
          type: 'spells',
          ownership,
          flags: { [MODULE.ID]: { [FLAGS.KIND]: LIST_KINDS.CUSTOM, creationDate: Date.now() } },
          system: { identifier: identifier.toLowerCase(), type, description: _loc('SPELLBOOK.Manager.CreateList.CustomDescription', { identifier }), spells: [] }
        }
      ]
    },
    { pack: PACK.SPELLS }
  );
  const page = journal?.pages?.contents[0];
  if (page) await dnd5e.registry.spellLists.register(page.uuid);
  ATLAS.log(3, `Created custom spell list "${name}"`, { identifier, type, uuid: page?.uuid });
  return page ?? null;
}

/**
 * Duplicate a spell list into the custom pack with tracking flags.
 * @param {object} originalSpellList - The original spell list document
 * @returns {Promise<object|null>} The duplicated page or null
 */
export async function duplicateSpellList(originalSpellList) {
  const existing = await findDuplicateSpellList(originalSpellList.uuid);
  if (existing) return existing;
  const pageData = foundry.utils.deepClone(originalSpellList.toObject());
  pageData.system = pageData.system || {};
  pageData.system.spells = Array.from(pageData.system.spells || []);
  pageData.flags = pageData.flags || {};
  pageData.flags[MODULE.ID] = {
    originalUuid: originalSpellList.uuid,
    originalName: originalSpellList.name,
    originalModTime: originalSpellList._stats?.modifiedTime || 0,
    originalVersion: originalSpellList._stats?.systemVersion || game.system.version,
    [FLAGS.KIND]: LIST_KINDS.DUPLICATE
  };
  const folder = await getOrCreateSpellListFolder(FOLDER_TYPES.MODIFIED);
  const ownership = { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.LIMITED, [game.user.id]: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER };
  const journal = await JournalEntry.create(
    {
      name: `${originalSpellList.parent.name} - ${originalSpellList.name}`,
      folder: folder?.id,
      ownership,
      pages: [{ name: originalSpellList.name, type: 'spells', ownership, flags: pageData.flags, system: pageData.system }]
    },
    { pack: PACK.SPELLS }
  );
  const page = journal?.pages?.contents[0];
  if (page) await updateSpellListMapping(originalSpellList.uuid, page.uuid);
  ATLAS.log(3, `Duplicated spell list "${originalSpellList.name}"`, { originalUuid: originalSpellList.uuid, uuid: page?.uuid });
  return page ?? null;
}

/**
 * Find a duplicate spell list in the custom pack by original UUID.
 * @param {string} originalUuid - UUID of the original spell list
 * @returns {Promise<object|null>} The duplicate page or null
 */
export async function findDuplicateSpellList(originalUuid) {
  const customPack = game.packs.get(PACK.SPELLS);
  if (!customPack) return null;
  let journals;
  try {
    journals = await customPack.getDocuments();
  } catch (err) {
    ATLAS.log(1, 'Error loading custom pack documents', err);
    return null;
  }
  for (const journal of journals) for (const page of journal.pages) if (page.flags?.[MODULE.ID]?.originalUuid === originalUuid) return page;
  return null;
}

/**
 * Remove a custom spell list and clean up its mapping.
 * @param {string} duplicateUuid - UUID of the duplicate spell list to remove
 * @returns {Promise<boolean>} Whether removal succeeded
 */
export async function removeCustomSpellList(duplicateUuid) {
  const page = await fromUuid(duplicateUuid);
  if (!page?.parent) return false;
  const originalUuid = page.flags?.[MODULE.ID]?.originalUuid;
  const name = page.name;
  await page.parent.delete();
  if (originalUuid) {
    const mappings = game.settings.get(MODULE.ID, SETTINGS.CUSTOM_SPELL_LIST_MAPPINGS) || {};
    delete mappings[originalUuid];
    await game.settings.set(MODULE.ID, SETTINGS.CUSTOM_SPELL_LIST_MAPPINGS, mappings);
    const hidden = game.settings.get(MODULE.ID, SETTINGS.HIDDEN_SPELL_LISTS) || [];
    if (hidden.includes(originalUuid))
      await game.settings.set(
        MODULE.ID,
        SETTINGS.HIDDEN_SPELL_LISTS,
        hidden.filter((u) => u !== originalUuid)
      );
  }
  ATLAS.log(3, `Removed custom spell list "${name}"`, { uuid: duplicateUuid, originalUuid });
  return true;
}

/**
 * Get validated mappings between original and custom spell lists, pruning stale entries.
 * @returns {Promise<Object<string, string>>} Mapping of original UUIDs to custom UUIDs
 */
export async function getValidCustomListMappings() {
  const mappings = game.settings.get(MODULE.ID, SETTINGS.CUSTOM_SPELL_LIST_MAPPINGS) || {};
  const customPack = game.packs.get(PACK.SPELLS);
  if (!customPack) return mappings;
  let journals;
  try {
    journals = await customPack.getDocuments();
  } catch (err) {
    ATLAS.log(2, 'Skipping mapping prune; custom pack unavailable', err);
    return mappings;
  }
  const livePageUuids = new Set();
  for (const journal of journals) for (const page of journal.pages) livePageUuids.add(page.uuid);
  const valid = {};
  const removedOriginals = [];
  for (const [originalUuid, customUuid] of Object.entries(mappings)) {
    if (livePageUuids.has(customUuid)) valid[originalUuid] = customUuid;
    else removedOriginals.push(originalUuid);
  }
  if (removedOriginals.length) {
    await game.settings.set(MODULE.ID, SETTINGS.CUSTOM_SPELL_LIST_MAPPINGS, valid);
    const hidden = game.settings.get(MODULE.ID, SETTINGS.HIDDEN_SPELL_LISTS) || [];
    const next = hidden.filter((u) => !removedOriginals.includes(u));
    if (next.length !== hidden.length) await game.settings.set(MODULE.ID, SETTINGS.HIDDEN_SPELL_LISTS, next);
  }
  return valid;
}

/**
 * Compare an original spell list against its custom duplicate for drift detection.
 * @param {string} originalUuid - UUID of the original spell list
 * @param {string} customUuid - UUID of the custom duplicate
 * @returns {Promise<object>} Comparison result with change counts and version data
 */
export async function compareListVersions(originalUuid, customUuid) {
  const original = await fromUuid(originalUuid);
  const custom = await fromUuid(customUuid);
  if (!original || !custom) return { canCompare: false, reason: !original ? 'Original not found' : 'Custom not found' };
  const originalModTime = original._stats?.modifiedTime || 0;
  const customModTime = custom._stats?.modifiedTime || 0;
  const originalVersion = original._stats?.systemVersion || '';
  const customVersion = custom._stats?.systemVersion || '';
  const savedOriginalModTime = custom.flags?.[MODULE.ID]?.originalModTime || 0;
  const savedOriginalVersion = custom.flags?.[MODULE.ID]?.originalVersion || '';
  const originalSpells = original.system.spells || new Set();
  const customSpells = custom.system.spells || new Set();
  return {
    canCompare: true,
    hasOriginalChanged: originalModTime > savedOriginalModTime || originalVersion !== savedOriginalVersion,
    added: [...customSpells].filter((uuid) => !originalSpells.has(uuid)).length,
    removed: [...originalSpells].filter((uuid) => !customSpells.has(uuid)).length,
    originalSpellCount: originalSpells.size,
    customSpellCount: customSpells.size,
    originalModTime,
    customModTime,
    originalVersion,
    customVersion,
    savedOriginalModTime,
    savedOriginalVersion
  };
}

/**
 * Create a merged spell list from multiple existing lists.
 * @param {string[]} spellListUuids - UUIDs of spell lists to merge
 * @param {string} mergedListName - Name for the merged list
 * @returns {Promise<object|null>} The created merged list page or null
 */
export async function createMergedSpellList(spellListUuids, mergedListName) {
  if (!Array.isArray(spellListUuids) || spellListUuids.length < 2) throw new Error('At least two spell lists are required to merge');
  const lists = [];
  for (const uuid of spellListUuids) {
    const list = await fromUuid(uuid);
    if (!list) throw new Error(`Unable to load spell list: ${uuid}`);
    lists.push(list);
  }
  const collected = [];
  for (const list of lists) {
    const spells = list.system.spells || [];
    for (const uuid of spells) collected.push(uuid);
  }
  const mergedSpells = Array.from(new Set(collected));
  const identifier = lists[0].system?.identifier || 'merged';
  const listNames = lists.map(getSpellListName).join(', ');
  const folder = await getOrCreateSpellListFolder(FOLDER_TYPES.MERGED);
  const ownership = { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.LIMITED, [game.user.id]: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER };
  const journal = await JournalEntry.create(
    {
      name: mergedListName,
      folder: folder?.id,
      ownership,
      pages: [
        {
          name: mergedListName,
          type: 'spells',
          ownership,
          flags: { [MODULE.ID]: { [FLAGS.KIND]: LIST_KINDS.MERGED, creationDate: Date.now(), sourceListUuids: spellListUuids } },
          system: {
            identifier: identifier.toLowerCase(),
            description: _loc('SPELLBOOK.Manager.CreateList.MultiMergedDescription', { listNames, count: lists.length }),
            spells: mergedSpells
          }
        }
      ]
    },
    { pack: PACK.SPELLS }
  );
  const page = journal?.pages?.contents[0];
  ATLAS.log(3, `Merged ${lists.length} spell lists into "${mergedListName}"`, { spellCount: mergedSpells.length, uuid: page?.uuid });
  return page ?? null;
}

/**
 * Add the spells of source lists to an existing editable list in place. Merged targets also record their sources.
 * @param {string} targetUuid - UUID of the merged, custom, or modified list to extend
 * @param {string[]} sourceUuids - UUIDs of spell lists to add
 * @returns {Promise<object|null>} The updated list page or null
 */
export async function appendToSpellList(targetUuid, sourceUuids) {
  const target = await fromUuid(targetUuid);
  const kind = target?.flags?.[MODULE.ID]?.[FLAGS.KIND];
  if (![LIST_KINDS.MERGED, LIST_KINDS.CUSTOM, LIST_KINDS.DUPLICATE].includes(kind)) return null;
  const isMerged = kind === LIST_KINDS.MERGED;
  const allSourceUuids = Array.from(new Set([...(isMerged ? target.flags[MODULE.ID].sourceListUuids || [] : []), ...sourceUuids]));
  const loaded = new Map(await Promise.all(allSourceUuids.map(async (uuid) => [uuid, await fromUuid(uuid)])));
  const spells = new Set(Array.from(target.system.spells || []));
  const sources = [...loaded.values()].filter(Boolean);
  const mismatched = [];
  for (const uuid of sourceUuids) {
    const source = loaded.get(uuid);
    if (!source) throw new Error(`Unable to load spell list: ${uuid}`);
    for (const spellUuid of source.system.spells || []) spells.add(spellUuid);
    if (source.system.identifier && source.system.identifier.toLowerCase() !== target.system.identifier) mismatched.push(getSpellListName(source));
  }
  if (mismatched.length) ui.notifications.warn(_loc('SPELLBOOK.Manager.MergeLists.IdentifierMismatch', { lists: mismatched.join(', '), target: target.name }));
  const update = { 'system.spells': Array.from(spells) };
  if (isMerged) {
    const listNames = sources.map(getSpellListName).join(', ');
    update['system.description'] = _loc('SPELLBOOK.Manager.CreateList.MultiMergedDescription', { listNames, count: sources.length });
    update[`flags.${MODULE.ID}.sourceListUuids`] = allSourceUuids;
  }
  await target.update(update);
  await ensureListRegistered(target.uuid);
  ATLAS.log(3, `Merged ${sourceUuids.length} spell lists into "${target.name}"`, { spellCount: spells.size, uuid: target.uuid });
  return target;
}

/**
 * Whether a spell item was granted rather than chosen: any non-class source, or always prepared by a class.
 * @param {object} spell - The spell item
 * @returns {boolean} True when the spell comes from a feat, species, subclass or other item, or is always prepared by its class
 */
export function isGrantedSpell(spell) {
  const sourceItem = spell?.system?.sourceItem;
  if (!sourceItem) return false;
  if (!sourceItem.startsWith(SOURCE_PREFIXES.CLASS)) return true;
  return spell.system.prepared === CONFIG.DND5E.spellPreparationStates.always.value;
}

/**
 * Find the actor's granted spell list page in the custom pack.
 * @param {object} actor - The actor document
 * @returns {Promise<object|null>} The granted list page or null
 */
export async function findGrantedSpellList(actor) {
  const pack = game.packs.get(PACK.SPELLS);
  if (!pack) return null;
  const index = await pack.getIndex({ fields: ['flags'] });
  const entry = index.find((e) => e.flags?.[MODULE.ID]?.actorId === actor.id && e.flags[MODULE.ID][FLAGS.KIND] === LIST_KINDS.GRANTED);
  if (!entry) return null;
  const journal = await pack.getDocument(entry._id);
  return journal?.pages.find((p) => p.type === 'spells') ?? null;
}

/**
 * Mirror the actor's granted spells into its granted spell list.
 * @param {object} actor - The actor document
 * @param {object} [options] - Sync options
 * @param {boolean} [options.create] - Create the list when the actor has none
 * @returns {Promise<object|null>} The granted list page, or null when absent or the user is not a GM
 */
export async function syncGrantedSpellList(actor, { create = false } = {}) {
  if (!game.user.isGM || !actor) return null;
  const spells = new Set();
  for (const spell of actor.itemTypes.spell) {
    if (!isGrantedSpell(spell)) continue;
    const uuid = spell._stats?.compendiumSource ?? spell.flags?.core?.sourceId;
    if (uuid) spells.add(uuid);
  }
  const page = await findGrantedSpellList(actor);
  if (page) {
    const current = page.system.spells ?? new Set();
    if (current.size !== spells.size || [...spells].some((uuid) => !current.has(uuid))) await page.update({ 'system.spells': [...spells] });
    return page;
  }
  if (!create || !spells.size) return null;
  const name = _loc('SPELLBOOK.Journal.GrantedListName', { name: actor.name });
  const folder = await getOrCreateSpellListFolder(FOLDER_TYPES.GRANTED);
  const flags = { [MODULE.ID]: { actorId: actor.id, [FLAGS.KIND]: LIST_KINDS.GRANTED, creationDate: Date.now() } };
  const ownership = { default: CONST.DOCUMENT_OWNERSHIP_LEVELS.LIMITED, [game.user.id]: CONST.DOCUMENT_OWNERSHIP_LEVELS.OWNER };
  const journal = await JournalEntry.create(
    {
      name,
      folder: folder?.id ?? null,
      ownership,
      flags,
      pages: [
        {
          name,
          type: 'spells',
          ownership,
          flags,
          system: {
            identifier: `${actor.name.toLowerCase().replace(/[^\da-z]/g, '-')}-granted`,
            type: SPELL_LIST_TYPES.ACTOR_SPELLBOOK,
            description: _loc('SPELLBOOK.Journal.GrantedListDescription', { name: actor.name }),
            spells: [...spells]
          }
        }
      ]
    },
    { pack: PACK.SPELLS }
  );
  ATLAS.log(3, `Created granted spell list for "${actor.name}"`, { spellCount: spells.size });
  return journal?.pages?.contents[0] ?? null;
}

/**
 * Get or create a folder in the custom spell lists pack.
 * @param {string} folderType - Folder type ('custom', 'merged', 'modified', or 'actorSpellbook')
 * @returns {Promise<object|null>} The folder document or null
 */
export async function getOrCreateSpellListFolder(folderType) {
  const locKeys = {
    [FOLDER_TYPES.CUSTOM]: 'SPELLBOOK.Manager.Folders.CustomSpellListsFolder',
    [FOLDER_TYPES.GRANTED]: 'SPELLBOOK.Manager.Folders.GrantedSpellListsFolder',
    [FOLDER_TYPES.MERGED]: 'SPELLBOOK.Manager.Folders.MergedSpellListsFolder',
    [FOLDER_TYPES.MODIFIED]: 'SPELLBOOK.Manager.Folders.ModifiedSpellListsFolder',
    [FOLDER_TYPES.ACTOR_SPELLBOOK]: 'SPELLBOOK.Manager.Folders.ActorSpellbooksFolder'
  };
  const locKey = locKeys[folderType];
  const folderName = _loc(locKey);
  const customPack = game.packs.get(PACK.SPELLS);
  const existing = customPack.folders.find((f) => f.getFlag(MODULE.ID, FLAGS.FOLDER_TYPE) === folderType) || customPack.folders.find((f) => f.name === folderName || f.name === locKey);
  if (existing) {
    const updates = {};
    if (existing.getFlag(MODULE.ID, FLAGS.FOLDER_TYPE) !== folderType) updates[`flags.${MODULE.ID}.${FLAGS.FOLDER_TYPE}`] = folderType;
    if (existing.name !== folderName) updates.name = folderName;
    if (Object.keys(updates).length) await existing.update(updates);
    return existing;
  }
  ATLAS.log(3, `Creating "${folderName}" folder in the custom spell list pack`, { folderType });
  return Folder.create({ name: folderName, type: 'JournalEntry', folder: null, flags: { [MODULE.ID]: { [FLAGS.FOLDER_TYPE]: folderType } } }, { pack: customPack.collection });
}

/**
 * Update the spell list mapping in world settings.
 * @param {string} originalUuid - UUID of the original spell list
 * @param {string} duplicateUuid - UUID of the duplicate spell list
 */
async function updateSpellListMapping(originalUuid, duplicateUuid) {
  const mappings = game.settings.get(MODULE.ID, SETTINGS.CUSTOM_SPELL_LIST_MAPPINGS);
  mappings[originalUuid] = duplicateUuid;
  await game.settings.set(MODULE.ID, SETTINGS.CUSTOM_SPELL_LIST_MAPPINGS, mappings);
}

/**
 * Whether a stock spell list is fully hidden by disabled dnd5e Compendium Browser sources.
 * @param {Set<string>|string[]} spells - The list's spell UUIDs
 * @param {boolean} [exempt] - Skip the check (custom/merged/actor-owned list)
 * @returns {boolean} Whether every spell in the list belongs to a disabled source
 */
export function isSourceHiddenSpellList(spells, exempt = false) {
  if (exempt) return false;
  const uuids = spells instanceof Set ? [...spells] : Array.isArray(spells) ? spells : [];
  if (!uuids.length) return false;
  return uuids.every((uuid) => {
    const pack = foundry.utils.parseUuid(uuid)?.collection;
    return pack instanceof foundry.documents.collections.CompendiumCollection ? !dnd5e.applications.settings.CompendiumBrowserSettingsConfig.isSourceEnabled(pack) : false;
  });
}

/**
 * Discover all spell-list pages across every JournalEntry.
 * @returns {Promise<object[]>} Metadata for every discoverable spell list
 */
export async function findAllSpellLists() {
  const lists = [];
  const packs = Array.from(game.packs).filter((p) => p.metadata.type === 'JournalEntry');
  const pagesByPack = await Promise.all(packs.map((pack) => getSpellListPages(pack)));
  const customIndex = packs.findIndex((pack) => pack.metadata.id === PACK.SPELLS);
  for (const [i, pack] of packs.entries()) if (i !== customIndex) harvestPackLists(pack, pagesByPack[i], lists, false);
  if (customIndex >= 0) harvestPackLists(packs[customIndex], pagesByPack[customIndex], lists, true);
  const customMappings = game.settings.get(MODULE.ID, SETTINGS.CUSTOM_SPELL_LIST_MAPPINGS) || {};
  for (const list of lists) {
    const duplicateUuid = customMappings[list.uuid];
    if (duplicateUuid) {
      const dup = await fromUuid(duplicateUuid);
      if (dup) {
        list.name = getSpellListName(dup);
        list.pageName = dup.name;
      }
    }
    const actorId = list.flags?.[MODULE.ID]?.actorId;
    if (!actorId) continue;
    const actor = game.actors.get(actorId);
    if (actor || list.isGranted) {
      list.isActorOwned = true;
      list.actorId = actorId;
      list.actorName = actor?.name;
    } else {
      list.isCustom = true;
      list.pack = _loc('SPELLBOOK.Manager.ListKind.PlayerSpellbook');
    }
  }
  disambiguateListNames(lists);
  return lists;
}

/**
 * Tell apart spell lists that share a display name: first by page name, then by journal name.
 * @param {Array<{name: string, pageName: string, journal: string, suffix: (string|undefined)}>} lists - Entries renamed in place; a suffix counts toward the name
 */
export function disambiguateListNames(lists) {
  if (!game.settings.get(MODULE.ID, SETTINGS.SHOW_LIST_PAGE_NAMES)) return;
  const rename = (label) => {
    const counts = new Map();
    const key = (list) => list.name + (list.suffix ?? '');
    for (const list of lists) counts.set(key(list), (counts.get(key(list)) ?? 0) + 1);
    for (const list of lists) if (counts.get(key(list)) > 1) list.name = label(list);
  };
  rename((list) => list.pageName ?? list.name);
  rename((list) => (list.journal ? `${list.name} (${list.journal})` : list.name));
}

/**
 * Add a pack's spell-list pages to an accumulator.
 * @param {object} pack - The pack the pages came from
 * @param {object[]} pages - Page index entries from getSpellListPages
 * @param {object[]} lists - Accumulator array to push into
 * @param {boolean} isCustomPack - Whether this is the module's custom pack
 */
function harvestPackLists(pack, pages, lists, isCustomPack) {
  let topLevelFolder = null;
  if (!isCustomPack && pack.folder) topLevelFolder = pack.folder.depth !== 1 ? (pack.folder.getParentFolders?.().at(-1)?.name ?? pack.folder.name) : pack.folder.name;
  for (const page of pages) {
    const flags = page.flags?.[MODULE.ID] || {};
    const kindLabel = KIND_SOURCE_LABELS[flags[FLAGS.KIND]];
    lists.push({
      uuid: page.uuid,
      name: getSpellListName(page),
      pageName: page.name,
      journal: page.journalName,
      pack: kindLabel ? _loc(kindLabel) : topLevelFolder || pack.metadata.label,
      packageName: pack.metadata.packageName,
      system: page.system,
      spellCount: page.system?.spells?.length ?? 0,
      spellCountLabel: formatSpellCount(page.system?.spells?.length ?? 0),
      identifier: page.system?.identifier,
      isCustom: flags[FLAGS.KIND] === LIST_KINDS.CUSTOM,
      isGranted: flags[FLAGS.KIND] === LIST_KINDS.GRANTED,
      isMerged: flags[FLAGS.KIND] === LIST_KINDS.MERGED,
      isModified: flags[FLAGS.KIND] === LIST_KINDS.DUPLICATE,
      flags: page.flags
    });
  }
}

/** @enum {string} Spell list types mapped to the dnd5e item registry that names them */
const NAME_REGISTRIES = { background: 'backgrounds', class: 'classes', race: 'species', subclass: 'subclasses' };

/**
 * Display name for a spell-list page, from the dnd5e item registry for its identifier, mirroring dnd5e's SpellList#name.
 * Module-authored lists and renamed copies keep their page name.
 * @param {object} page - Spell-list journal page
 * @returns {string} Display name
 */
export function getSpellListName(page) {
  const flags = page.flags?.[MODULE.ID] ?? {};
  if (flags[FLAGS.KIND] && page.name !== flags.originalName) return page.name;
  return dnd5e.registry[NAME_REGISTRIES[page.system?.type]]?.get(page.system?.identifier)?.name ?? page.name;
}

/** @type {string[]} Page fields a pack index carries for spell-list discovery */
const SPELL_PAGE_FIELDS = ['pages.name', 'pages.type', `pages.flags.${MODULE.ID}`, 'pages.system.type', 'pages.system.identifier', 'pages.system.spells'];

/**
 * Spell-list pages in a pack, read from its index without loading journal documents.
 * @param {object} pack - JournalEntry compendium pack
 * @returns {Promise<object[]>} Page index entries with uuid and journalName added
 */
export async function getSpellListPages(pack) {
  try {
    const index = await pack.getIndex({ fields: SPELL_PAGE_FIELDS });
    return Array.from(index).flatMap((journal) =>
      (journal.pages ?? []).filter((page) => page.type === 'spells').map((page) => ({ ...page, uuid: `${journal.uuid}.JournalEntryPage.${page._id}`, journalName: journal.name }))
    );
  } catch (error) {
    ATLAS.log(2, `Error indexing pack "${pack.collection}"`, error);
    return [];
  }
}
