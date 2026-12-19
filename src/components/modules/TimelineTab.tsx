import React, { useState, useEffect } from 'react';
import { TimelineEvent } from '../../types';
import { StorageService } from '../../db/storage';
import { Calendar, Plus, Trash2, Edit3 } from 'lucide-react';

interface TimelineTabProps {
  novelId: string;
  onTimelineUpdated?: (events: TimelineEvent[]) => void;
}

export const TimelineTab: React.FC<TimelineTabProps> = ({ novelId, onTimelineUpdated }) => {
  const [timeline, setTimeline] = useState<TimelineEvent[]>(() => StorageService.getTimeline(novelId));
  const [isEditing, setIsEditing] = useState(false);
  const [selected, setSelected] = useState<TimelineEvent | null>(timeline[0] || null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const [actOrPhase, setActOrPhase] = useState('Act I');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [chronologyOrder, setChronologyOrder] = useState(1);
  const [charInput, setCharInput] = useState('');
  const [charactersInvolved, setCharactersInvolved] = useState<string[]>([]);

  useEffect(() => {
    const fresh = StorageService.getTimeline(novelId);
    setTimeline(fresh);
    setSelected(fresh[0] || null);
    setIsEditing(false);
    setPendingDeleteId(null);
  }, [novelId]);

  const openNew = () => {
    setActOrPhase('Act I');
    setTitle('');
    setDescription('');
    setChronologyOrder(timeline.length + 1);
    setCharactersInvolved([]);
    setSelected(null);
    setIsEditing(true);
  };

  const openEdit = (ev: TimelineEvent) => {
    setSelected(ev);
    setActOrPhase(ev.actOrPhase);
    setTitle(ev.title);
    setDescription(ev.description);
    setChronologyOrder(ev.chronologyOrder);
    setCharactersInvolved(ev.charactersInvolved || []);
    setIsEditing(true);
  };

  const addCharacterTag = () => {
    if (!charInput.trim()) return;
    setCharactersInvolved([...charactersInvolved, charInput.trim()]);
    setCharInput('');
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;

    let updated: TimelineEvent[];
    if (selected) {
      updated = timeline.map((t) =>
        t.id === selected.id
          ? { ...t, actOrPhase, title, description, chronologyOrder: Number(chronologyOrder), charactersInvolved }
          : t
      );
      setSelected(updated.find((t) => t.id === selected.id) || null);
    } else {
      const newEv: TimelineEvent = {
        id: `time-${Date.now()}`,
        novelId,
        actOrPhase,
        title,
        description,
        chronologyOrder: Number(chronologyOrder),
        charactersInvolved,
      };
      updated = [...timeline, newEv];
      setSelected(newEv);
    }

    updated.sort((a, b) => a.chronologyOrder - b.chronologyOrder);
    await StorageService.saveTimeline(novelId, updated);
    setTimeline(updated);
    onTimelineUpdated?.(updated);
    setIsEditing(false);
  };

  const requestDelete = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setPendingDeleteId(id);
  };

  const confirmDelete = async (id: string) => {
    const updated = timeline.filter((t) => t.id !== id);
    await StorageService.saveTimeline(novelId, updated);
    setTimeline(updated);
    onTimelineUpdated?.(updated);
    setPendingDeleteId(null);
    if (selected?.id === id) {
      setSelected(updated[0] || null);
      setIsEditing(false);
    }
  };

  return (
    <div className="space-y-6 max-w-6xl mx-auto p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-zinc-200 dark:border-zinc-800">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-700 text-white flex items-center justify-center shrink-0">
            <Calendar className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              Timeline & Plot Chronology
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Sequence acts, scenes, and historical events cleanly
            </p>
          </div>
        </div>
        <button
          onClick={openNew}
          className="min-h-[44px] flex items-center gap-2 bg-indigo-700 hover:bg-indigo-800 text-white px-4 py-2 rounded-xl text-xs font-medium"
        >
          <Plus className="w-4 h-4" /> Add Event
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 space-y-2.5 h-fit">
          <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 px-1">
            Events ({timeline.length})
          </h3>
          {pendingDeleteId && (() => {
            const target = timeline.find((ev) => ev.id === pendingDeleteId);
            if (!target) return null;
            return (
              <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 space-y-2 text-xs">
                <div className="font-semibold text-red-900 dark:text-red-200">
                  Delete timeline event #{target.chronologyOrder} &ldquo;{target.title}&rdquo;?
                </div>
                <p className="text-[11px] text-red-800 dark:text-red-300">
                  This permanently removes the event from your plot chronology.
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
            {timeline.length === 0 ? (
              <p className="text-xs text-zinc-500 py-6 text-center">No events recorded yet.</p>
            ) : (
              timeline.map((ev) => {
                const active = selected?.id === ev.id && !isEditing;
                return (
                <div
                  key={ev.id}
                  role="button"
                  tabIndex={0}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => {
                    setSelected(ev);
                    setIsEditing(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelected(ev);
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
                    <span className="text-[11px] font-mono-tabular text-zinc-500 dark:text-zinc-400">
                      #{ev.chronologyOrder} · {ev.actOrPhase}
                    </span>
                    <h4 className="font-display font-semibold text-sm truncate">{ev.title}</h4>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        openEdit(ev);
                      }}
                      aria-label={`Edit ${ev.title}`}
                      className="p-2 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={(e) => requestDelete(ev.id, e)}
                      aria-label={`Delete ${ev.title}`}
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
                {selected ? 'Edit Timeline Event' : 'New Timeline Event'}
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-xs font-medium mb-1">Order #</label>
                  <input
                    type="number"
                    value={chronologyOrder}
                    onChange={(e) => setChronologyOrder(Number(e.target.value))}
                    className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">Act / Phase</label>
                  <input
                    type="text"
                    value={actOrPhase}
                    onChange={(e) => setActOrPhase(e.target.value)}
                    className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">Title *</label>
                  <input
                    type="text"
                    required
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium mb-1">Event Description</label>
                <textarea
                  rows={4}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-3 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-medium mb-1">Characters Involved</label>
                <div className="flex gap-2 mb-2">
                  <input
                    type="text"
                    value={charInput}
                    onChange={(e) => setCharInput(e.target.value)}
                    placeholder="Character name..."
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        addCharacterTag();
                      }
                    }}
                    className="flex-1 min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-xs"
                  />
                  <button
                    type="button"
                    onClick={addCharacterTag}
                    className="min-h-[40px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs"
                  >
                    Add
                  </button>
                </div>
                <div className="flex flex-wrap gap-2">
                  {charactersInvolved.map((c, idx) => (
                    <span
                      key={idx}
                      className="bg-zinc-100 dark:bg-zinc-800 px-2.5 py-1 rounded-lg text-xs flex items-center gap-1.5"
                    >
                      {c}
                      <button
                        type="button"
                        onClick={() => setCharactersInvolved(charactersInvolved.filter((_, i) => i !== idx))}
                        className="text-zinc-400 hover:text-red-500"
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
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
                  Save Event
                </button>
              </div>
            </form>
          ) : selected ? (
            <div className="space-y-4">
              <div className="flex items-start justify-between pb-3 border-b border-zinc-200 dark:border-zinc-800">
                <div>
                  <span className="text-xs font-mono-tabular text-zinc-500 dark:text-zinc-400">
                    #{selected.chronologyOrder} · {selected.actOrPhase}
                  </span>
                  <h3 className="font-display text-2xl font-semibold mt-0.5">{selected.title}</h3>
                </div>
                <button
                  onClick={() => openEdit(selected)}
                  className="min-h-[40px] px-3 py-1.5 rounded-xl border border-zinc-200 dark:border-zinc-800 text-xs font-medium flex items-center gap-1.5"
                >
                  <Edit3 className="w-3.5 h-3.5" /> Edit
                </button>
              </div>

              <div className="p-4 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 space-y-3 text-sm">
                <div>
                  <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 block mb-1">Description</span>
                  <p className="whitespace-pre-wrap">{selected.description || 'No description provided.'}</p>
                </div>
                {(selected.charactersInvolved?.length || 0) > 0 && (
                  <div>
                    <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 block mb-1">
                      Characters Involved
                    </span>
                    <div className="flex flex-wrap gap-2">
                      {selected.charactersInvolved.map((c, i) => (
                        <span key={i} className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 px-2.5 py-1 rounded-lg text-xs">
                          {c}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="text-center py-16 text-zinc-500">
              <Calendar className="w-10 h-10 mx-auto mb-2 opacity-40" />
              <p className="text-sm">Select an event or click Add Event.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
