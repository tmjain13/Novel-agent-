import React, { useState, useEffect } from 'react';
import { WorldBuildingItem } from '../../types';
import { StorageService } from '../../db/storage';
import { Globe, Plus, Trash2, Edit3 } from 'lucide-react';

interface WorldTabProps {
  novelId: string;
  onWorldUpdated?: (items: WorldBuildingItem[]) => void;
}

const WORLD_CATEGORIES: WorldBuildingItem['category'][] = [
  'Location',
  'Culture',
  'History',
  'Organization',
  'Rule',
  'Geography',
  'Technology',
  'Magic',
  'Mythology',
  'Politics',
];

export const WorldTab: React.FC<WorldTabProps> = ({ novelId, onWorldUpdated }) => {
  const [worldItems, setWorldItems] = useState<WorldBuildingItem[]>(() => StorageService.getWorld(novelId));
  const [isEditing, setIsEditing] = useState(false);
  const [selectedItem, setSelectedItem] = useState<WorldBuildingItem | null>(worldItems[0] || null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const [category, setCategory] = useState<WorldBuildingItem['category']>('Location');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [significance, setSignificance] = useState('');

  useEffect(() => {
    const fresh = StorageService.getWorld(novelId);
    setWorldItems(fresh);
    setSelectedItem(fresh[0] || null);
    setIsEditing(false);
    setPendingDeleteId(null);
  }, [novelId]);

  const openNew = () => {
    setCategory('Location');
    setName('');
    setDescription('');
    setSignificance('');
    setSelectedItem(null);
    setIsEditing(true);
  };

  const openEdit = (item: WorldBuildingItem) => {
    setSelectedItem(item);
    setCategory(item.category);
    setName(item.name);
    setDescription(item.description);
    setSignificance(item.significance);
    setIsEditing(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;

    let updated: WorldBuildingItem[];
    if (selectedItem) {
      updated = worldItems.map((w) =>
        w.id === selectedItem.id ? { ...w, category, name, description, significance } : w
      );
      setSelectedItem(updated.find((w) => w.id === selectedItem.id) || null);
    } else {
      const newItem: WorldBuildingItem = {
        id: `world-${Date.now()}`,
        novelId,
        category,
        name,
        description,
        significance,
      };
      updated = [newItem, ...worldItems];
      setSelectedItem(newItem);
    }

    await StorageService.saveWorld(novelId, updated);
    setWorldItems(updated);
    onWorldUpdated?.(updated);
    setIsEditing(false);
  };

  const requestDelete = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setPendingDeleteId(id);
  };

  const confirmDelete = async (id: string) => {
    const updated = worldItems.filter((w) => w.id !== id);
    await StorageService.saveWorld(novelId, updated);
    setWorldItems(updated);
    onWorldUpdated?.(updated);
    setPendingDeleteId(null);
    if (selectedItem?.id === id) {
      setSelectedItem(updated[0] || null);
      setIsEditing(false);
    }
  };

  return (
    <div className="space-y-6 max-w-6xl mx-auto p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-zinc-200 dark:border-zinc-800">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-700 text-white flex items-center justify-center shrink-0">
            <Globe className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              Worldbuilding
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Locations, civilizations, organizations, technology, magic, mythology, and laws
            </p>
          </div>
        </div>
        <button
          onClick={openNew}
          className="min-h-[44px] flex items-center gap-2 bg-indigo-700 hover:bg-indigo-800 text-white px-4 py-2 rounded-xl text-xs font-medium"
        >
          <Plus className="w-4 h-4" /> Add Lore Entry
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 space-y-2.5 h-fit">
          <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 px-1">
            Lore Entries ({worldItems.length})
          </h3>
          {pendingDeleteId && (() => {
            const target = worldItems.find((w) => w.id === pendingDeleteId);
            if (!target) return null;
            return (
              <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 space-y-2 text-xs">
                <div className="font-semibold text-red-900 dark:text-red-200">
                  Delete lore entry &ldquo;{target.name}&rdquo;?
                </div>
                <p className="text-[11px] text-red-800 dark:text-red-300">
                  This permanently removes this {target.category} entry from your project.
                </p>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    onClick={() => setPendingDeleteId(null)}
                    className="min-h-[34px] px-2.5 rounded-lg border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 font-medium"
                  >
                    Cancel
                  </button>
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
            {worldItems.length === 0 ? (
              <p className="text-xs text-zinc-500 py-6 text-center">No lore entries yet.</p>
            ) : (
              worldItems.map((item) => {
                const active = selectedItem?.id === item.id && !isEditing;
                return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => {
                    setSelectedItem(item);
                    setIsEditing(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelectedItem(item);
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
                    <h4 className="font-display font-semibold text-sm truncate">{item.name}</h4>
                    <p className="text-xs text-zinc-500 dark:text-zinc-400">{item.category}</p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        openEdit(item);
                      }}
                      aria-label={`Edit ${item.name}`}
                      className="p-2 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={(e) => requestDelete(item.id, e)}
                      aria-label={`Delete ${item.name}`}
                      className="p-2 text-zinc-400 hover:text-red-500"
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

        <div className="lg:col-span-2 bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 sm:p-6">
          {isEditing ? (
            <form onSubmit={handleSave} className="space-y-4">
              <h3 className="font-display text-lg font-semibold">
                {selectedItem ? 'Edit Lore Entry' : 'New Lore Entry'}
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium mb-1">Name *</label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">Category</label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value as WorldBuildingItem['category'])}
                    className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  >
                    {WORLD_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium mb-1">Description</label>
                <textarea
                  rows={4}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-3 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-medium mb-1">Significance to Story</label>
                <textarea
                  rows={3}
                  value={significance}
                  onChange={(e) => setSignificance(e.target.value)}
                  className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-3 text-sm"
                />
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
                  Save Lore
                </button>
              </div>
            </form>
          ) : selectedItem ? (
            <div className="space-y-4">
              <div className="flex items-start justify-between pb-3 border-b border-zinc-200 dark:border-zinc-800">
                <div>
                  <span className="text-xs text-zinc-500 dark:text-zinc-400">{selectedItem.category}</span>
                  <h3 className="font-display text-2xl font-semibold mt-0.5">{selectedItem.name}</h3>
                </div>
                <button
                  onClick={() => openEdit(selectedItem)}
                  className="min-h-[40px] px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-1.5"
                >
                  <Edit3 className="w-3.5 h-3.5" /> Edit
                </button>
              </div>
              <div className="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-3 text-sm">
                <div>
                  <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 block mb-1">Description</span>
                  <p className="whitespace-pre-wrap">{selectedItem.description || 'No description provided.'}</p>
                </div>
                {selectedItem.significance && (
                  <div>
                    <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 block mb-1">
                      Significance
                    </span>
                    <p className="whitespace-pre-wrap">{selectedItem.significance}</p>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="text-center py-16 text-zinc-500">
              <Globe className="w-10 h-10 mx-auto mb-2 opacity-40" />
              <p className="text-sm">Select a lore item or click Add Lore Entry.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
