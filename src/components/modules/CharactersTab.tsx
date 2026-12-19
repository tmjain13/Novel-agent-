import React, { useState, useEffect } from 'react';
import { Character, StoryBible, CharacterRelationship, RelationshipType } from '../../types';
import { StorageService } from '../../db/storage';
import { CHARACTER_TEMPLATES } from '../../data/starterPacks';
import { Users, Plus, Trash2, Edit3, Lock, Copy, Archive, Network } from 'lucide-react';

interface CharactersTabProps {
  novelId: string;
  guide?: StoryBible;
  onCharactersUpdated?: (chars: Character[]) => void;
  onGuideUpdated?: (guide: StoryBible) => void;
}

const RELATIONSHIP_TYPES: RelationshipType[] = [
  'Family',
  'Friendship',
  'Rivalry',
  'Romance',
  'Mentorship',
  'Conflict',
  'Custom',
];

const REL_COLORS: Record<RelationshipType, string> = {
  Family: '#0F766E',
  Friendship: '#2563EB',
  Rivalry: '#D97706',
  Romance: '#E11D48',
  Mentorship: '#7C3AED',
  Conflict: '#DC2626',
  Custom: '#52525B',
};

export const CharactersTab: React.FC<CharactersTabProps> = ({
  novelId,
  guide,
  onCharactersUpdated,
  onGuideUpdated,
}) => {
  const [characters, setCharacters] = useState<Character[]>(() => StorageService.getCharacters(novelId));
  const [selectedChar, setSelectedChar] = useState<Character | null>(characters[0] || null);
  const [isEditing, setIsEditing] = useState(false);
  const [viewMode, setViewMode] = useState<'profiles' | 'map'>('profiles');
  const [showArchived, setShowArchived] = useState(false);
  const [pendingDeleteCharId, setPendingDeleteCharId] = useState<string | null>(null);

  // Character form state
  const [name, setName] = useState('');
  const [role, setRole] = useState<Character['role']>('Supporting');
  const [archetype, setArchetype] = useState('');
  const [age, setAge] = useState('');
  const [appearance, setAppearance] = useState('');
  const [personality, setPersonality] = useState('');
  const [motivation, setMotivation] = useState('');
  const [background, setBackground] = useState('');
  const [relationships, setRelationships] = useState('');
  const [voiceStyle, setVoiceStyle] = useState('');
  const [firstAppearance, setFirstAppearance] = useState('');
  const [status, setStatus] = useState<NonNullable<Character['status']>>('Active');
  const [arc, setArc] = useState('');
  const [secrets, setSecrets] = useState('');
  const [notes, setNotes] = useState('');
  const [canonLocked, setCanonLocked] = useState(false);
  const [attribution, setAttribution] = useState('');

  // Relationship map state
  const [localGuide, setLocalGuide] = useState<StoryBible>(() => guide || StorageService.getStoryBible(novelId));
  const [fromId, setFromId] = useState('');
  const [toId, setToId] = useState('');
  const [relType, setRelType] = useState<RelationshipType>('Friendship');
  const [relLabel, setRelLabel] = useState('');

  useEffect(() => {
    const fresh = StorageService.getCharacters(novelId);
    setCharacters(fresh);
    setSelectedChar(fresh[0] || null);
    setIsEditing(false);
    setPendingDeleteCharId(null);
    setLocalGuide(guide || StorageService.getStoryBible(novelId));
  }, [novelId]);

  useEffect(() => {
    if (guide) setLocalGuide(guide);
  }, [guide]);

  const openNewCharacter = () => {
    setName('');
    setRole('Supporting');
    setArchetype('');
    setAge('');
    setAppearance('');
    setPersonality('');
    setMotivation('');
    setBackground('');
    setRelationships('');
    setVoiceStyle('');
    setFirstAppearance('');
    setStatus('Active');
    setArc('');
    setSecrets('');
    setNotes('');
    setCanonLocked(false);
    setAttribution('');
    setSelectedChar(null);
    setViewMode('profiles');
    setIsEditing(true);
  };

  const applyTemplate = (templateId: string) => {
    const tpl = CHARACTER_TEMPLATES.find((t) => t.id === templateId);
    if (!tpl) return;
    setArchetype(tpl.archetype);
    setRole(tpl.role);
    if (tpl.personality && !personality) setPersonality(tpl.personality);
    if (tpl.motivation && !motivation) setMotivation(tpl.motivation);
    if (tpl.arc && !arc) setArc(tpl.arc);
  };

  const openEditCharacter = (char: Character) => {
    setSelectedChar(char);
    setName(char.name);
    setRole(char.role);
    setArchetype(char.archetype || '');
    setAge(char.age);
    setAppearance(char.appearance);
    setPersonality(char.personality);
    setMotivation(char.motivation);
    setBackground(char.background);
    setRelationships(char.relationships);
    setVoiceStyle(char.voiceStyle || '');
    setFirstAppearance(char.firstAppearance || '');
    setStatus(char.status || (char.archived ? 'Archived' : 'Active'));
    setArc(char.arc);
    setSecrets(char.secrets);
    setNotes(char.notes);
    setCanonLocked(Boolean(char.canonLocked));
    setAttribution(char.attribution || '');
    setViewMode('profiles');
    setIsEditing(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;

    const isArchived = status === 'Archived';
    let updated: Character[];
    if (selectedChar) {
      updated = characters.map((c) =>
        c.id === selectedChar.id
          ? {
              ...c,
              name,
              role,
              archetype: archetype || undefined,
              age,
              appearance,
              personality,
              motivation,
              background,
              relationships,
              voiceStyle: voiceStyle.trim() || undefined,
              firstAppearance: firstAppearance.trim() || undefined,
              status,
              archived: isArchived,
              arc,
              secrets,
              notes,
              canonLocked,
              attribution: attribution.trim() || undefined,
            }
          : c
      );
      setSelectedChar(updated.find((c) => c.id === selectedChar.id) || null);
    } else {
      const newChar: Character = {
        id: `char-${Date.now()}`,
        novelId,
        name,
        role,
        archetype: archetype || undefined,
        age,
        appearance,
        personality,
        motivation,
        background,
        relationships,
        voiceStyle: voiceStyle.trim() || undefined,
        firstAppearance: firstAppearance.trim() || undefined,
        status,
        archived: isArchived,
        arc,
        secrets,
        notes,
        canonLocked,
        attribution: attribution.trim() || undefined,
      };
      updated = [newChar, ...characters];
      setSelectedChar(newChar);
    }

    await StorageService.saveCharacters(novelId, updated);
    setCharacters(updated);
    onCharactersUpdated?.(updated);
    setIsEditing(false);
  };

  const handleDuplicate = async (char: Character, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const copy: Character = {
      ...char,
      id: `char-${Date.now()}`,
      name: `${char.name} (Copy)`,
    };
    const updated = [copy, ...characters];
    await StorageService.saveCharacters(novelId, updated);
    setCharacters(updated);
    onCharactersUpdated?.(updated);
    setSelectedChar(copy);
  };

  const handleToggleArchive = async (char: Character, e?: React.MouseEvent) => {
    e?.stopPropagation();
    const nextArchived = !char.archived;
    const updated = characters.map((c) =>
      c.id === char.id
        ? {
            ...c,
            archived: nextArchived,
            status: nextArchived ? ('Archived' as const) : ('Active' as const),
          }
        : c
    );
    await StorageService.saveCharacters(novelId, updated);
    setCharacters(updated);
    onCharactersUpdated?.(updated);
    if (selectedChar?.id === char.id) {
      setSelectedChar(updated.find((c) => c.id === char.id) || null);
    }
  };

  const requestDelete = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setPendingDeleteCharId(id);
  };

  const confirmDelete = async (id: string) => {
    const updated = characters.filter((c) => c.id !== id);
    await StorageService.saveCharacters(novelId, updated);
    setCharacters(updated);
    onCharactersUpdated?.(updated);
    setPendingDeleteCharId(null);
    if (selectedChar?.id === id) {
      setSelectedChar(updated[0] || null);
      setIsEditing(false);
    }
  };

  const relList = localGuide.characterRelationships || [];

  const handleAddRelationship = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fromId || !toId || fromId === toId) return;
    const nextRel: CharacterRelationship = {
      id: `rel-${Date.now()}`,
      fromCharacterId: fromId,
      toCharacterId: toId,
      type: relType,
      label: relLabel.trim() || relType,
    };
    const updatedGuide: StoryBible = {
      ...localGuide,
      characterRelationships: [nextRel, ...relList],
    };
    await StorageService.saveStoryBible(updatedGuide);
    setLocalGuide(updatedGuide);
    onGuideUpdated?.(updatedGuide);
    setRelLabel('');
  };

  const handleDeleteRelationship = async (relId: string) => {
    const updatedGuide: StoryBible = {
      ...localGuide,
      characterRelationships: relList.filter((r) => r.id !== relId),
    };
    await StorageService.saveStoryBible(updatedGuide);
    setLocalGuide(updatedGuide);
    onGuideUpdated?.(updatedGuide);
  };

  const visibleCast = characters.filter((c) => (showArchived ? true : !c.archived));
  const activeCastForMap = characters.filter((c) => !c.archived);

  // Compute circular coordinates for optional visual SVG Relationship Map
  const mapNodes = activeCastForMap.map((c, idx) => {
    const total = Math.max(1, activeCastForMap.length);
    const angle = (idx / total) * Math.PI * 2 - Math.PI / 2;
    const radius = total <= 2 ? 95 : 135;
    return {
      char: c,
      x: 240 + Math.cos(angle) * radius,
      y: 185 + Math.sin(angle) * radius,
    };
  });

  return (
    <div className="space-y-6 max-w-6xl mx-auto p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-zinc-200 dark:border-zinc-800">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-700 text-white flex items-center justify-center shrink-0">
            <Users className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              Characters &amp; Relationship Map
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Voice, archetypes, canon locks, archiving, and optional relationship map
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => setViewMode(viewMode === 'profiles' ? 'map' : 'profiles')}
            className={`min-h-[44px] flex items-center gap-2 px-4 py-2 rounded-xl border text-xs font-medium ${
              viewMode === 'map'
                ? 'bg-zinc-900 dark:bg-zinc-100 text-white dark:text-zinc-900 border-zinc-900 dark:border-zinc-100'
                : 'border-zinc-300 dark:border-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800'
            }`}
          >
            <Network className="w-4 h-4" />
            {viewMode === 'map' ? 'Back to Profiles' : `Relationship Map (${relList.length})`}
          </button>
          <button
            onClick={openNewCharacter}
            className="min-h-[44px] flex items-center gap-2 bg-indigo-700 hover:bg-indigo-800 text-white px-4 py-2 rounded-xl text-xs font-medium"
          >
            <Plus className="w-4 h-4" /> Add Character
          </button>
        </div>
      </div>

      {viewMode === 'map' ? (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4">
            <h3 className="text-sm font-semibold mb-3">Visual Cast Connections</h3>
            {activeCastForMap.length < 2 ? (
              <div className="py-16 text-center text-xs text-zinc-500">
                Add at least 2 active characters to visualize their relationships.
              </div>
            ) : (
              <svg viewBox="0 0 480 370" className="w-full h-auto max-h-[420px] bg-zinc-50 dark:bg-zinc-950 rounded-xl border border-zinc-200 dark:border-zinc-800">
                {relList.map((rel) => {
                  const a = mapNodes.find((n) => n.char.id === rel.fromCharacterId);
                  const b = mapNodes.find((n) => n.char.id === rel.toCharacterId);
                  if (!a || !b) return null;
                  const mx = (a.x + b.x) / 2;
                  const my = (a.y + b.y) / 2;
                  const stroke = REL_COLORS[rel.type] || '#64748B';
                  return (
                    <g key={rel.id}>
                      <line x1={a.x} y1={a.y} x2={b.x} y2={b.y} stroke={stroke} strokeWidth={2} strokeOpacity={0.75} />
                      <rect x={mx - 36} y={my - 9} width={72} height={18} rx={4} fill="#FFFFFF" stroke={stroke} strokeWidth={1} />
                      <text x={mx} y={my + 4} textAnchor="middle" fontSize="9" fill="#18181B" fontWeight="600">
                        {(rel.label || rel.type).slice(0, 12)}
                      </text>
                    </g>
                  );
                })}

                {mapNodes.map((n) => (
                  <g key={n.char.id}>
                    <circle cx={n.x} cy={n.y} r={24} fill="#4338CA" />
                    <text x={n.x} y={n.y + 4} textAnchor="middle" fontSize="10" fill="#FFFFFF" fontWeight="600">
                      {n.char.name.slice(0, 10)}
                    </text>
                    <text x={n.x} y={n.y + 36} textAnchor="middle" fontSize="9" fill="#71717A">
                      {n.char.role}
                    </text>
                  </g>
                ))}
              </svg>
            )}
          </div>

          <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 space-y-4 h-fit">
            <h3 className="text-sm font-semibold">Manage Relationship Links</h3>
            <form onSubmit={handleAddRelationship} className="space-y-2.5">
              <select
                value={fromId}
                onChange={(e) => setFromId(e.target.value)}
                className="w-full min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
              >
                <option value="">From character...</option>
                {activeCastForMap.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
              <select
                value={toId}
                onChange={(e) => setToId(e.target.value)}
                className="w-full min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
              >
                <option value="">To character...</option>
                {activeCastForMap.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
              <select
                value={relType}
                onChange={(e) => setRelType(e.target.value as RelationshipType)}
                className="w-full min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
              >
                {RELATIONSHIP_TYPES.map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
              <input
                type="text"
                value={relLabel}
                onChange={(e) => setRelLabel(e.target.value)}
                placeholder="Custom label (e.g. Estranged Sibling)..."
                className="w-full min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
              />
              <button
                type="submit"
                disabled={!fromId || !toId || fromId === toId}
                className="w-full min-h-[42px] rounded-xl bg-indigo-700 text-white text-xs font-medium disabled:opacity-40"
              >
                Add Link
              </button>
            </form>

            <div className="space-y-2 max-h-60 overflow-y-auto pt-2 border-t border-zinc-200 dark:border-zinc-800">
              {relList.length === 0 ? (
                <p className="text-xs text-zinc-500">No links recorded yet.</p>
              ) : (
                relList.map((rel) => {
                  const a = characters.find((c) => c.id === rel.fromCharacterId);
                  const b = characters.find((c) => c.id === rel.toCharacterId);
                  return (
                    <div key={rel.id} className="p-2.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <div className="font-medium truncate">
                          {a?.name || 'Unknown'} ↔ {b?.name || 'Unknown'}
                        </div>
                        <div className="text-[11px] text-zinc-500">
                          {rel.type}{rel.label && rel.label !== rel.type ? ` · ${rel.label}` : ''}
                        </div>
                      </div>
                      <button
                        onClick={() => handleDeleteRelationship(rel.id)}
                        className="p-1.5 text-zinc-400 hover:text-red-500 shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          {/* Cast List */}
          <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 space-y-2.5 h-fit">
            <div className="flex items-center justify-between px-1">
              <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400">
                Cast ({visibleCast.length})
              </h3>
              {characters.some((c) => c.archived) && (
                <button
                  onClick={() => setShowArchived(!showArchived)}
                  className="text-[11px] text-indigo-700 dark:text-indigo-400 hover:underline"
                >
                  {showArchived ? 'Hide archived' : 'Show archived'}
                </button>
              )}
            </div>
            {pendingDeleteCharId && (() => {
              const target = characters.find((c) => c.id === pendingDeleteCharId);
              if (!target) return null;
              return (
                <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 space-y-2 text-xs">
                  <div className="font-semibold text-red-900 dark:text-red-200">
                    Delete character &ldquo;{target.name}&rdquo;?
                  </div>
                  <p className="text-[11px] text-red-800 dark:text-red-300">
                    This permanently removes their profile. You can archive them instead to keep their history.
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() => setPendingDeleteCharId(null)}
                      className="min-h-[34px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-medium"
                    >
                      Cancel
                    </button>
                    {!target.archived && (
                      <button
                        type="button"
                        onClick={async () => {
                          await handleToggleArchive(target);
                          setPendingDeleteCharId(null);
                        }}
                        className="min-h-[34px] px-2.5 rounded-lg border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/50 text-amber-900 dark:text-amber-200 font-medium"
                      >
                        Archive Instead
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => confirmDelete(target.id)}
                      className="min-h-[34px] px-2.5 rounded-lg bg-red-600 hover:bg-red-700 text-white font-medium"
                    >
                      Confirm Delete
                    </button>
                  </div>
                </div>
              );
            })()}
            <div className="space-y-1.5 max-h-[540px] overflow-y-auto">
              {visibleCast.length === 0 ? (
                <p className="text-xs text-zinc-500 py-6 text-center">No active characters.</p>
              ) : (
                visibleCast.map((char) => {
                  const active = selectedChar?.id === char.id && !isEditing;
                  return (
                  <div
                    key={char.id}
                    role="button"
                    tabIndex={0}
                    aria-current={active ? 'true' : undefined}
                    onClick={() => {
                      setSelectedChar(char);
                      setIsEditing(false);
                    }}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setSelectedChar(char);
                        setIsEditing(false);
                      }
                    }}
                    className={`p-3 rounded-xl border cursor-pointer transition-colors flex items-center justify-between ${
                      active
                        ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-500'
                        : 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200 dark:border-zinc-800'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <h4 className="font-display font-semibold text-sm truncate">{char.name}</h4>
                        {char.canonLocked && <Lock className="w-3 h-3 text-indigo-600 shrink-0" />}
                      </div>
                      <p className="text-xs text-zinc-500 dark:text-zinc-400 truncate">
                        {char.role}
                        {char.archetype ? ` · ${char.archetype}` : ''}
                        {char.status && char.status !== 'Active' ? ` · ${char.status}` : ''}
                      </p>
                    </div>
                    <div className="flex items-center gap-0.5 shrink-0">
                      <button
                        onClick={(e) => handleDuplicate(char, e)}
                        title="Duplicate Character"
                        aria-label={`Duplicate ${char.name}`}
                        className="p-1.5 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                      >
                        <Copy className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={(e) => handleToggleArchive(char, e)}
                        title={char.archived ? 'Unarchive' : 'Archive'}
                        aria-label={char.archived ? `Unarchive ${char.name}` : `Archive ${char.name}`}
                        className="p-1.5 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                      >
                        <Archive className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          openEditCharacter(char);
                        }}
                        title="Edit"
                        aria-label={`Edit ${char.name}`}
                        className="p-1.5 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                      >
                        <Edit3 className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={(e) => requestDelete(char.id, e)}
                        title="Delete"
                        aria-label={`Delete ${char.name}`}
                        className="p-1.5 text-zinc-400 hover:text-red-500"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Form or Detail */}
          <div className="lg:col-span-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 sm:p-6">
            {isEditing ? (
              <form onSubmit={handleSave} className="space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-zinc-200 dark:border-zinc-800">
                  <h3 className="font-display text-lg font-semibold">
                    {selectedChar ? 'Edit Character' : 'New Character'}
                  </h3>
                  <select
                    defaultValue=""
                    onChange={(e) => applyTemplate(e.target.value)}
                    className="min-h-[38px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                  >
                    <option value="" disabled>
                      Apply Archetype Template...
                    </option>
                    {CHARACTER_TEMPLATES.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.archetype} ({t.role})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium mb-1">Character Name *</label>
                    <input
                      type="text"
                      required
                      value={name}
                      onChange={(e) => setName(e.target.value)}
                      className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Role</label>
                    <select
                      value={role}
                      onChange={(e) => setRole(e.target.value as Character['role'])}
                      className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                    >
                      <option value="Protagonist">Protagonist</option>
                      <option value="Antagonist">Antagonist</option>
                      <option value="Supporting">Supporting</option>
                      <option value="Minor">Minor</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Status</label>
                    <select
                      value={status}
                      onChange={(e) => setStatus(e.target.value as NonNullable<Character['status']>)}
                      className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                    >
                      <option value="Active">Active</option>
                      <option value="Deceased">Deceased</option>
                      <option value="Unknown">Unknown</option>
                      <option value="Archived">Archived</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium mb-1">Archetype</label>
                    <input
                      type="text"
                      value={archetype}
                      onChange={(e) => setArchetype(e.target.value)}
                      placeholder="e.g. Reluctant Mentor"
                      className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Age</label>
                    <input
                      type="text"
                      value={age}
                      onChange={(e) => setAge(e.target.value)}
                      className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">First Appearance</label>
                    <input
                      type="text"
                      value={firstAppearance}
                      onChange={(e) => setFirstAppearance(e.target.value)}
                      placeholder="e.g. Chapter 2, Harbor Scene"
                      className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium mb-1">Appearance</label>
                    <input
                      type="text"
                      value={appearance}
                      onChange={(e) => setAppearance(e.target.value)}
                      className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Speech / Voice Style</label>
                    <input
                      type="text"
                      value={voiceStyle}
                      onChange={(e) => setVoiceStyle(e.target.value)}
                      placeholder="Cadence, slang, formality, verbal tics..."
                      className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Personality</label>
                    <textarea
                      rows={2}
                      value={personality}
                      onChange={(e) => setPersonality(e.target.value)}
                      className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-2.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Motivation</label>
                    <textarea
                      rows={2}
                      value={motivation}
                      onChange={(e) => setMotivation(e.target.value)}
                      className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-2.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Background</label>
                    <textarea
                      rows={2}
                      value={background}
                      onChange={(e) => setBackground(e.target.value)}
                      className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-2.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Relationships</label>
                    <textarea
                      rows={2}
                      value={relationships}
                      onChange={(e) => setRelationships(e.target.value)}
                      className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-2.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Character Arc</label>
                    <textarea
                      rows={2}
                      value={arc}
                      onChange={(e) => setArc(e.target.value)}
                      className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-2.5 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Secrets / Hidden Details</label>
                    <textarea
                      rows={2}
                      value={secrets}
                      onChange={(e) => setSecrets(e.target.value)}
                      className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-2.5 text-sm"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-center">
                  <div>
                    <label className="block text-xs font-medium mb-1">Source Attribution (Optional)</label>
                    <input
                      type="text"
                      value={attribution}
                      onChange={(e) => setAttribution(e.target.value)}
                      placeholder="e.g. Historical archive or public-domain reference..."
                      className="w-full min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                    />
                  </div>
                  <label className="flex items-center gap-2 pt-4 cursor-pointer text-xs font-medium">
                    <input
                      type="checkbox"
                      checked={canonLocked}
                      onChange={(e) => setCanonLocked(e.target.checked)}
                      className="w-4 h-4 accent-indigo-600 rounded"
                    />
                    Canon Lock (Flag inconsistencies during Continuity Checks)
                  </label>
                </div>

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setIsEditing(false)}
                    className="min-h-[44px] px-4 py-2 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="min-h-[44px] px-5 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium"
                  >
                    Save Character
                  </button>
                </div>
              </form>
            ) : selectedChar ? (
              <div className="space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-2 pb-3 border-b border-zinc-200 dark:border-zinc-800">
                  <div>
                    <div className="text-xs text-zinc-500 dark:text-zinc-400">
                      {selectedChar.role}
                      {selectedChar.archetype ? ` · ${selectedChar.archetype}` : ''}
                      {selectedChar.age ? ` · Age ${selectedChar.age}` : ''}
                      {selectedChar.status ? ` · ${selectedChar.status}` : ''}
                      {selectedChar.canonLocked ? ' · Canon Locked' : ''}
                    </div>
                    <h3 className="font-display text-2xl font-semibold mt-1">{selectedChar.name}</h3>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      onClick={() => handleDuplicate(selectedChar)}
                      className="min-h-[40px] px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-1.5"
                    >
                      <Copy className="w-3.5 h-3.5" /> Duplicate
                    </button>
                    <button
                      onClick={() => openEditCharacter(selectedChar)}
                      className="min-h-[40px] px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-1.5"
                    >
                      <Edit3 className="w-3.5 h-3.5" /> Edit
                    </button>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                  {[
                    ['Appearance', selectedChar.appearance],
                    ['Voice / Speech Style', selectedChar.voiceStyle],
                    ['First Appearance', selectedChar.firstAppearance],
                    ['Personality', selectedChar.personality],
                    ['Motivation', selectedChar.motivation],
                    ['Background', selectedChar.background],
                    ['Relationships', selectedChar.relationships],
                    ['Character Arc', selectedChar.arc],
                    ['Secrets', selectedChar.secrets],
                    ['Attribution', selectedChar.attribution],
                  ]
                    .filter(([, val]) => Boolean(val))
                    .map(([label, val]) => (
                      <div
                        key={label}
                        className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800"
                      >
                        <span className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400 block mb-1">
                          {label}
                        </span>
                        <p className="text-sm text-zinc-800 dark:text-zinc-200">{val}</p>
                      </div>
                    ))}
                </div>
              </div>
            ) : (
              <div className="text-center py-16 text-zinc-500">
                <Users className="w-10 h-10 mx-auto mb-2 opacity-40" />
                <p className="text-sm">Select a character or click Add Character to start.</p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

