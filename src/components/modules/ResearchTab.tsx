import React, { useState, useEffect } from 'react';
import { ResearchItem } from '../../types';
import { StorageService } from '../../db/storage';
import { sanitizeExternalUrl } from '../../utils/browserCapabilities';
import { BookMarked, Plus, Trash2, Edit3, CheckCircle2, AlertCircle } from 'lucide-react';

interface ResearchTabProps {
  novelId: string;
  onResearchUpdated?: (items: ResearchItem[]) => void;
}

export const ResearchTab: React.FC<ResearchTabProps> = ({ novelId, onResearchUpdated }) => {
  const [research, setResearch] = useState<ResearchItem[]>(() => StorageService.getResearch(novelId));
  const [isEditing, setIsEditing] = useState(false);
  const [selected, setSelected] = useState<ResearchItem | null>(research[0] || null);
  const [pendingDeleteId, setPendingDeleteId] = useState<string | null>(null);

  const [question, setQuestion] = useState('');
  const [findings, setFindings] = useState('');
  const [sourceTitle, setSourceTitle] = useState('');
  const [sourceUrl, setSourceUrl] = useState('');
  const [author, setAuthor] = useState('');
  const [publicationDate, setPublicationDate] = useState('');
  const [notes, setNotes] = useState('');
  const [verified, setVerified] = useState(false);

  useEffect(() => {
    const fresh = StorageService.getResearch(novelId);
    setResearch(fresh);
    setSelected(fresh[0] || null);
    setIsEditing(false);
    setPendingDeleteId(null);
  }, [novelId]);

  const openNew = () => {
    setQuestion('');
    setFindings('');
    setSourceTitle('');
    setSourceUrl('');
    setAuthor('');
    setPublicationDate('');
    setNotes('');
    setVerified(false);
    setSelected(null);
    setIsEditing(true);
  };

  const openEdit = (item: ResearchItem) => {
    setSelected(item);
    setQuestion(item.question);
    setFindings(item.findings);
    setSourceTitle(item.sourceTitle);
    setSourceUrl(item.sourceUrl);
    setAuthor(item.author);
    setPublicationDate(item.publicationDate);
    setNotes(item.notes);
    setVerified(item.verified);
    setIsEditing(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!question.trim()) return;

    let updated: ResearchItem[];
    if (selected) {
      updated = research.map((r) =>
        r.id === selected.id
          ? { ...r, question, findings, sourceTitle, sourceUrl, author, publicationDate, notes, verified }
          : r
      );
      setSelected(updated.find((r) => r.id === selected.id) || null);
    } else {
      const newItem: ResearchItem = {
        id: `res-${Date.now()}`,
        novelId,
        question,
        findings,
        sourceTitle,
        sourceUrl,
        author,
        publicationDate,
        notes,
        verified,
      };
      updated = [newItem, ...research];
      setSelected(newItem);
    }

    await StorageService.saveResearch(novelId, updated);
    setResearch(updated);
    onResearchUpdated?.(updated);
    setIsEditing(false);
  };

  const requestDelete = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setPendingDeleteId(id);
  };

  const confirmDelete = async (id: string) => {
    const updated = research.filter((r) => r.id !== id);
    await StorageService.saveResearch(novelId, updated);
    setResearch(updated);
    onResearchUpdated?.(updated);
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
            <BookMarked className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              Research & Citations
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Track verified facts, historical records, and attribution sources
            </p>
          </div>
        </div>
        <button
          onClick={openNew}
          className="min-h-[44px] flex items-center gap-2 bg-indigo-700 hover:bg-indigo-800 text-white px-4 py-2 rounded-xl text-xs font-medium"
        >
          <Plus className="w-4 h-4" /> Add Research Note
        </button>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-4 space-y-2.5 h-fit">
          <h3 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 px-1">
            Topics ({research.length})
          </h3>
          {pendingDeleteId && (() => {
            const target = research.find((r) => r.id === pendingDeleteId);
            if (!target) return null;
            return (
              <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900/60 space-y-2 text-xs">
                <div className="font-semibold text-red-900 dark:text-red-200">
                  Delete research note &ldquo;{target.question}&rdquo;?
                </div>
                <p className="text-[11px] text-red-800 dark:text-red-300">
                  This permanently deletes the note and citation record.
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
            {research.length === 0 ? (
              <p className="text-xs text-zinc-500 py-6 text-center">No research notes yet.</p>
            ) : (
              research.map((item) => {
                const active = selected?.id === item.id && !isEditing;
                return (
                <div
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => {
                    setSelected(item);
                    setIsEditing(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.target !== e.currentTarget) return;
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setSelected(item);
                      setIsEditing(false);
                    }
                  }}
                  className={`p-3 rounded-xl border cursor-pointer transition-colors flex items-center justify-between ${
                    active
                      ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-500'
                      : 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200 dark:border-zinc-800'
                  }`}
                >
                  <div className="truncate pr-2">
                    <div className="flex items-center gap-1.5">
                      {item.verified ? (
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                      ) : (
                        <AlertCircle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                      )}
                      <h4 className="font-display font-semibold text-sm truncate">{item.question}</h4>
                    </div>
                    <p className="text-xs text-zinc-500 truncate mt-0.5">{item.sourceTitle || 'No source listed'}</p>
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        openEdit(item);
                      }}
                      aria-label={`Edit ${item.question}`}
                      className="p-2 text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-100"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={(e) => requestDelete(item.id, e)}
                      aria-label={`Delete ${item.question}`}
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
                {selected ? 'Edit Research Note' : 'New Research Note'}
              </h3>
              <div>
                <label className="block text-xs font-medium mb-1">Research Question / Topic *</label>
                <input
                  type="text"
                  required
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-medium mb-1">Findings & Facts</label>
                <textarea
                  rows={3}
                  value={findings}
                  onChange={(e) => setFindings(e.target.value)}
                  className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-3 text-sm"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium mb-1">Source Title</label>
                  <input
                    type="text"
                    value={sourceTitle}
                    onChange={(e) => setSourceTitle(e.target.value)}
                    className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">Source URL</label>
                  <input
                    type="text"
                    value={sourceUrl}
                    onChange={(e) => setSourceUrl(e.target.value)}
                    className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">Author / Archive</label>
                  <input
                    type="text"
                    value={author}
                    onChange={(e) => setAuthor(e.target.value)}
                    className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">Publication Date</label>
                  <input
                    type="text"
                    value={publicationDate}
                    onChange={(e) => setPublicationDate(e.target.value)}
                    className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 text-sm"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium mb-1">Notes</label>
                <textarea
                  rows={2}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-3 text-sm"
                />
              </div>

              <label className="flex items-center gap-2 text-xs font-medium cursor-pointer">
                <input
                  type="checkbox"
                  checked={verified}
                  onChange={(e) => setVerified(e.target.checked)}
                  className="w-4 h-4 accent-indigo-600 rounded"
                />
                Verified source / fact
              </label>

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
                  Save Research
                </button>
              </div>
            </form>
          ) : selected ? (
            <div className="space-y-4">
              <div className="flex items-start justify-between pb-3 border-b border-zinc-200 dark:border-zinc-800">
                <div>
                  <span className="text-xs text-zinc-500 dark:text-zinc-400">
                    {selected.verified ? 'Verified Fact' : 'Unverified Note'}
                  </span>
                  <h3 className="font-display text-2xl font-semibold mt-0.5">{selected.question}</h3>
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
                  <span className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 block mb-1">Findings</span>
                  <p className="whitespace-pre-wrap">{selected.findings || 'No findings recorded.'}</p>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-zinc-200 dark:border-zinc-800 text-xs">
                  <div>
                    <span className="text-zinc-500">Source: </span>
                    <span className="font-medium">{selected.sourceTitle || 'N/A'}</span>
                  </div>
                  <div>
                    <span className="text-zinc-500">Author: </span>
                    <span className="font-medium">{selected.author || 'N/A'}</span>
                  </div>
                  <div>
                    <span className="text-zinc-500">Date: </span>
                    <span className="font-medium">{selected.publicationDate || 'N/A'}</span>
                  </div>
                  {selected.sourceUrl && (() => {
                    const safeHref = sanitizeExternalUrl(selected.sourceUrl);
                    return (
                      <div className="truncate">
                        <span className="text-zinc-500">URL: </span>
                        {safeHref ? (
                          <a
                            href={safeHref}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-indigo-700 dark:text-indigo-400 hover:underline"
                          >
                            {selected.sourceUrl}
                          </a>
                        ) : (
                          <span className="text-zinc-600 dark:text-zinc-400" title="Only http:// and https:// URLs are clickable">
                            {selected.sourceUrl}
                          </span>
                        )}
                      </div>
                    );
                  })()}
                </div>
                {selected.notes && (
                  <div className="pt-2 border-t border-zinc-200 dark:border-zinc-800 text-xs">
                    <span className="text-zinc-500 block mb-1">Notes</span>
                    <p>{selected.notes}</p>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="text-center py-16 text-zinc-500">
              <BookMarked className="w-10 h-10 mx-auto mb-2 opacity-40" />
              <p className="text-sm">Select a research topic or click Add Research Note.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
