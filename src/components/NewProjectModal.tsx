import React, { useState, useRef } from 'react';
import { X, Plus, BookOpen } from 'lucide-react';
import { STARTER_PACKS, StarterPack, createRecordsFromStarterPack } from '../data/starterPacks';
import { StorageService } from '../db/storage';
import { ProjectType } from '../types';
import { useDialogAccessibility } from '../hooks/useDialogAccessibility';

interface NewProjectModalProps {
  isFirstLaunch?: boolean;
  onCreated: (projectId: string) => void;
  onClose?: () => void;
}

export const NewProjectModal: React.FC<NewProjectModalProps> = ({
  isFirstLaunch = false,
  onCreated,
  onClose,
}) => {
  const [selectedPack, setSelectedPack] = useState<StarterPack>(STARTER_PACKS[0]); // Blank Project default
  const [title, setTitle] = useState('');
  const [genre, setGenre] = useState('');
  const [language, setLanguage] = useState('English');
  const [projectType, setProjectType] = useState<ProjectType>('novel');
  const [creating, setCreating] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogAccessibility(true, dialogRef);

  const handleSelectPack = (pack: StarterPack) => {
    setSelectedPack(pack);
    setProjectType(pack.projectType);
    if (pack.id !== 'blank' && !genre.trim()) {
      setGenre(pack.genre);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    try {
      const id = `novel-${Date.now()}`;
      const chosenTitle =
        title.trim() || (selectedPack.id === 'blank' ? 'Untitled Project' : selectedPack.sampleTitle);
      const bundle = createRecordsFromStarterPack(
        { ...selectedPack, projectType },
        id,
        chosenTitle,
        genre.trim() || selectedPack.genre,
        language.trim() || 'English'
      );
      await StorageService.createProjectBundle(bundle);
      onCreated(id);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={isFirstLaunch ? 'Welcome to AI Novel Studio' : 'Create New Writing Project'}
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-sm flex items-end sm:items-center justify-center p-0 sm:p-4 overflow-y-auto"
    >
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-t-3xl sm:rounded-2xl max-w-3xl w-full max-h-[92vh] flex flex-col shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-zinc-200 dark:border-zinc-800 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-indigo-700 text-white flex items-center justify-center">
              <BookOpen className="w-4 h-4" />
            </div>
            <div>
              <h2 className="font-display text-lg font-semibold text-zinc-900 dark:text-zinc-100">
                {isFirstLaunch ? 'Welcome to AI Novel Studio' : 'Create New Writing Project'}
              </h2>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {isFirstLaunch
                  ? 'Start writing immediately—no account or AI API key required.'
                  : 'Every project keeps isolated chapters, characters, Story Guide, and AI chats.'}
              </p>
            </div>
          </div>
          {onClose && (
            <button
              onClick={onClose}
              aria-label="Close modal"
              className="min-h-[44px] min-w-[44px] flex items-center justify-center rounded-xl text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800"
            >
              <X className="w-5 h-5" />
            </button>
          )}
        </div>

        {/* Form Body */}
        <form onSubmit={handleCreate} className="p-6 space-y-5 overflow-y-auto flex-1">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1.5">
                Project Title
              </label>
              <input
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={selectedPack.id === 'blank' ? 'e.g. The Glass Observatory' : selectedPack.sampleTitle}
                className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3.5 py-2 text-base text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1.5">
                Format / Project Type
              </label>
              <select
                value={projectType}
                onChange={(e) => setProjectType(e.target.value as ProjectType)}
                className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 py-2 text-sm text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
              >
                <option value="novel">Novel</option>
                <option value="short-story">Short Story</option>
                <option value="screenplay">Screenplay / Script</option>
                <option value="manga">Manga / Graphic Fiction</option>
                <option value="non-fiction">Non-Fiction / Biography / Research</option>
                <option value="worldbuilding">Worldbuilding Compendium</option>
                <option value="custom">Custom Writing Project</option>
              </select>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1.5">
                  Genre (Optional)
                </label>
                <input
                  type="text"
                  value={genre}
                  onChange={(e) => setGenre(e.target.value)}
                  placeholder={selectedPack.genre}
                  className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 py-2 text-sm text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-zinc-700 dark:text-zinc-300 mb-1.5">
                  Language
                </label>
                <input
                  type="text"
                  value={language}
                  onChange={(e) => setLanguage(e.target.value)}
                  placeholder="English, Hindi, Spanish..."
                  className="w-full min-h-[44px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl px-3 py-2 text-sm text-zinc-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
            </div>
          </div>

          {/* Starter Template Chooser */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-xs font-medium text-zinc-700 dark:text-zinc-300">
                Choose Blank Project or Optional Starter Pack
              </label>
              <span className="text-xs text-zinc-500 dark:text-zinc-400">
                {selectedPack.name}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5 max-h-64 overflow-y-auto pr-1">
              {STARTER_PACKS.map((pack) => {
                const active = selectedPack.id === pack.id;
                return (
                  <button
                    key={pack.id}
                    type="button"
                    onClick={() => handleSelectPack(pack)}
                    className={`text-left p-3 rounded-xl border transition-colors min-h-[44px] ${
                      active
                        ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-600 dark:border-indigo-400'
                        : 'bg-zinc-50 dark:bg-zinc-950 border-zinc-200 dark:border-zinc-800 hover:border-zinc-400 dark:hover:border-zinc-600'
                    }`}
                  >
                    <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                      {pack.name}
                    </div>
                    <div className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5 line-clamp-2">
                      {pack.description}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="flex items-center justify-end gap-3 pt-3 border-t border-zinc-200 dark:border-zinc-800">
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="min-h-[44px] px-4 py-2 rounded-xl text-sm font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800"
              >
                Cancel
              </button>
            )}
            <button
              type="submit"
              disabled={creating}
              className="min-h-[44px] px-5 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-sm font-medium flex items-center gap-2 transition-colors disabled:opacity-50"
            >
              <Plus className="w-4 h-4" />
              {creating ? 'Creating...' : 'Start Writing'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
