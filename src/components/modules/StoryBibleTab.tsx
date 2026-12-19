import React, { useState, useEffect } from 'react';
import { StoryBible, CustomGuideSection } from '../../types';
import { StorageService } from '../../db/storage';
import { BookOpen, Save, Check, Plus, Trash2, FileUp, ChevronDown, ChevronRight } from 'lucide-react';

interface StoryBibleTabProps {
  novelId: string;
  onGuideUpdated?: (guide: StoryBible) => void;
}

export const StoryBibleTab: React.FC<StoryBibleTabProps> = ({ novelId, onGuideUpdated }) => {
  const [bible, setBible] = useState<StoryBible>(() => StorageService.getStoryBible(novelId));
  const [saved, setSaved] = useState(false);

  const [ruleInput, setRuleInput] = useState('');
  const [constraintInput, setConstraintInput] = useState('');
  const [themeInput, setThemeInput] = useState('');
  const [showWorldFields, setShowWorldFields] = useState(false);

  // Custom sections
  const [secTitle, setSecTitle] = useState('');
  const [secContent, setSecContent] = useState('');

  // Import raw notes preview
  const [showImport, setShowImport] = useState(false);
  const [rawNotes, setRawNotes] = useState('');

  useEffect(() => {
    setBible(StorageService.getStoryBible(novelId));
  }, [novelId]);

  const handleSave = async () => {
    await StorageService.saveStoryBible(bible);
    onGuideUpdated?.(bible);
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  const addToList = (
    field: 'storyRules' | 'importantFacts' | 'writingConstraints' | 'themes',
    value: string,
    clearFn: (s: string) => void
  ) => {
    if (!value.trim()) return;
    setBible({ ...bible, [field]: [...bible[field], value.trim()] });
    clearFn('');
  };

  const removeFromList = (
    field: 'storyRules' | 'importantFacts' | 'writingConstraints' | 'themes',
    index: number
  ) => {
    const updated = [...bible[field]];
    updated.splice(index, 1);
    setBible({ ...bible, [field]: updated });
  };

  const handleAddCustomSection = (e: React.FormEvent) => {
    e.preventDefault();
    if (!secTitle.trim() || !secContent.trim()) return;
    const sec: CustomGuideSection = {
      id: `sec-${Date.now()}`,
      title: secTitle.trim(),
      category: 'Custom',
      content: secContent.trim(),
    };
    setBible({ ...bible, customSections: [...(bible.customSections || []), sec] });
    setSecTitle('');
    setSecContent('');
  };

  const handleApplyImportedNotes = () => {
    if (!rawNotes.trim()) return;
    const sec: CustomGuideSection = {
      id: `sec-${Date.now()}`,
      title: `Imported Notes (${new Date().toLocaleDateString()})`,
      category: 'Imported',
      content: rawNotes.trim(),
    };
    setBible({ ...bible, customSections: [...(bible.customSections || []), sec] });
    setRawNotes('');
    setShowImport(false);
  };

  return (
    <div className="space-y-6 max-w-5xl mx-auto p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-zinc-200 dark:border-zinc-800">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-700 text-white flex items-center justify-center shrink-0">
            <BookOpen className="w-5 h-5" />
          </div>
          <div>
            <h2 className="font-display text-xl font-semibold text-zinc-900 dark:text-zinc-100">
              Story Guide
            </h2>
            <p className="text-xs text-zinc-500 dark:text-zinc-400">
              Premise, themes, rules, worldbuilding notes, and custom reference sections
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowImport(!showImport)}
            className="min-h-[44px] px-3.5 py-2 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center gap-1.5"
          >
            <FileUp className="w-4 h-4" /> Import Notes
          </button>
          <button
            onClick={handleSave}
            className="min-h-[44px] px-4 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-medium flex items-center gap-1.5"
          >
            {saved ? <Check className="w-4 h-4" /> : <Save className="w-4 h-4" />}
            {saved ? 'Saved' : 'Save Guide'}
          </button>
        </div>
      </div>

      {showImport && (
        <div className="p-4 rounded-2xl bg-indigo-50/60 dark:bg-indigo-950/30 border border-indigo-200 dark:border-indigo-800 space-y-3">
          <div className="text-xs font-semibold">Import Raw Outline or Reference Notes</div>
          <textarea
            rows={4}
            value={rawNotes}
            onChange={(e) => setRawNotes(e.target.value)}
            placeholder="Paste rough ideas, world notes, or character sketches..."
            className="w-full bg-white dark:bg-zinc-950 border border-zinc-300 dark:border-zinc-700 rounded-xl p-3 text-xs"
          />
          <div className="flex justify-end gap-2">
            <button onClick={() => setShowImport(false)} className="px-3 py-1.5 rounded-lg text-xs">
              Cancel
            </button>
            <button
              onClick={handleApplyImportedNotes}
              className="px-4 py-1.5 rounded-lg bg-indigo-700 text-white text-xs font-medium"
            >
              Add as Story Guide Section
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
          <div>
            <label className="block text-xs font-semibold mb-1.5">Core Premise & Central Hook</label>
            <textarea
              rows={4}
              value={bible.premise}
              onChange={(e) => setBible({ ...bible, premise: e.target.value })}
              placeholder="What is the central premise of this work?"
              className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl p-3 text-sm"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold mb-1.5">Primary Setting</label>
            <textarea
              rows={3}
              value={bible.setting}
              onChange={(e) => setBible({ ...bible, setting: e.target.value })}
              placeholder="Time, place, atmosphere, and scale..."
              className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl p-3 text-sm"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold mb-1.5">Narrative Perspective (POV)</label>
            <input
              type="text"
              value={bible.narrativePerspective}
              onChange={(e) => setBible({ ...bible, narrativePerspective: e.target.value })}
              placeholder="e.g. Third-person limited, First-person..."
              className="w-full min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-sm"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold mb-1.5">Core Conflicts & Mysteries</label>
            <textarea
              rows={2}
              value={bible.conflicts || ''}
              onChange={(e) => setBible({ ...bible, conflicts: e.target.value })}
              placeholder="Key interpersonal, societal, or internal conflicts..."
              className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl p-3 text-sm"
            />
          </div>
        </div>

        <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-5">
          {/* Themes */}
          <div>
            <label className="block text-xs font-semibold mb-2">Themes</label>
            <div className="flex gap-2 mb-2">
              <input
                type="text"
                value={themeInput}
                onChange={(e) => setThemeInput(e.target.value)}
                placeholder="Add theme..."
                onKeyDown={(e) =>
                  e.key === 'Enter' && !e.nativeEvent.isComposing && (e.preventDefault(), addToList('themes', themeInput, setThemeInput))
                }
                className="flex-1 min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-xs"
              />
              <button
                type="button"
                onClick={() => addToList('themes', themeInput, setThemeInput)}
                className="min-h-[40px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium"
              >
                Add
              </button>
            </div>
            <div className="flex flex-wrap gap-2">
              {bible.themes.map((t, idx) => (
                <span
                  key={idx}
                  className="bg-zinc-100 dark:bg-zinc-800 px-2.5 py-1 rounded-lg text-xs flex items-center gap-1.5"
                >
                  {t}
                  <button onClick={() => removeFromList('themes', idx)} className="text-zinc-400 hover:text-red-500">
                    ×
                  </button>
                </span>
              ))}
            </div>
          </div>

          {/* World Rules */}
          <div>
            <label className="block text-xs font-semibold mb-2">Story Rules & World Logic</label>
            <div className="flex gap-2 mb-2">
              <input
                type="text"
                value={ruleInput}
                onChange={(e) => setRuleInput(e.target.value)}
                placeholder="Add canonical rule..."
                onKeyDown={(e) =>
                  e.key === 'Enter' && !e.nativeEvent.isComposing && (e.preventDefault(), addToList('storyRules', ruleInput, setRuleInput))
                }
                className="flex-1 min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-xs"
              />
              <button
                type="button"
                onClick={() => addToList('storyRules', ruleInput, setRuleInput)}
                className="min-h-[40px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium"
              >
                Add
              </button>
            </div>
            <ul className="space-y-1.5 max-h-36 overflow-y-auto">
              {bible.storyRules.map((r, idx) => (
                <li
                  key={idx}
                  className="bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 px-3 py-2 rounded-xl text-xs flex items-center justify-between"
                >
                  <span>{r}</span>
                  <button onClick={() => removeFromList('storyRules', idx)} className="text-zinc-400 hover:text-red-500">
                    ×
                  </button>
                </li>
              ))}
            </ul>
          </div>

          {/* AI Writing Constraints */}
          <div>
            <label className="block text-xs font-semibold mb-2">Writing Constraints</label>
            <div className="flex gap-2 mb-2">
              <input
                type="text"
                value={constraintInput}
                onChange={(e) => setConstraintInput(e.target.value)}
                placeholder="e.g. Avoid anachronisms, keep chapters under 2,500 words..."
                onKeyDown={(e) =>
                  e.key === 'Enter' && !e.nativeEvent.isComposing && (e.preventDefault(), addToList('writingConstraints', constraintInput, setConstraintInput))
                }
                className="flex-1 min-h-[40px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-xs"
              />
              <button
                type="button"
                onClick={() => addToList('writingConstraints', constraintInput, setConstraintInput)}
                className="min-h-[40px] px-3 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium"
              >
                Add
              </button>
            </div>
            <ul className="space-y-1.5 max-h-36 overflow-y-auto">
              {bible.writingConstraints.map((c, idx) => (
                <li
                  key={idx}
                  className="bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 px-3 py-2 rounded-xl text-xs flex items-center justify-between"
                >
                  <span>{c}</span>
                  <button
                    onClick={() => removeFromList('writingConstraints', idx)}
                    className="text-zinc-400 hover:text-red-500"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>

      {/* Collapsible Extended Worldbuilding Fields */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
        <button
          type="button"
          onClick={() => setShowWorldFields(!showWorldFields)}
          className="w-full flex items-center justify-between text-sm font-semibold"
        >
          <span>Extended Worldbuilding & Lore Fields (Optional)</span>
          {showWorldFields ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
        </button>

        {showWorldFields && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
            {(
              [
                ['glossary', 'Glossary / Key Terms'],
                ['geography', 'Geography & Environments'],
                ['cultures', 'Cultures & Customs'],
                ['history', 'Historical Background'],
                ['politicalSystems', 'Political & Social Systems'],
                ['scienceTech', 'Science / Technology'],
                ['magicSystems', 'Magic / Speculative Systems'],
                ['mythology', 'Mythology & Traditions'],
              ] as const
            ).map(([field, label]) => (
              <div key={field}>
                <label className="block text-xs font-medium mb-1">{label}</label>
                <textarea
                  rows={2}
                  value={(bible[field] as string) || ''}
                  onChange={(e) => setBible({ ...bible, [field]: e.target.value })}
                  className="w-full bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl p-2.5 text-xs"
                />
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Custom Sections */}
      <div className="bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 rounded-2xl p-5 space-y-4">
        <h3 className="text-sm font-semibold">Custom Story Guide Sections</h3>
        <form onSubmit={handleAddCustomSection} className="grid grid-cols-1 sm:grid-cols-4 gap-2">
          <input
            type="text"
            value={secTitle}
            onChange={(e) => setSecTitle(e.target.value)}
            placeholder="Section title (e.g. Case Evidence)..."
            className="min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-xs"
          />
          <input
            type="text"
            value={secContent}
            onChange={(e) => setSecContent(e.target.value)}
            placeholder="Notes or details..."
            className="sm:col-span-2 min-h-[42px] bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 rounded-xl px-3 text-xs"
          />
          <button
            type="submit"
            className="min-h-[42px] px-4 rounded-xl border border-zinc-300 dark:border-zinc-700 text-xs font-medium flex items-center justify-center gap-1"
          >
            <Plus className="w-3.5 h-3.5" /> Add Section
          </button>
        </form>

        {(bible.customSections?.length || 0) > 0 && (
          <div className="space-y-2">
            {bible.customSections!.map((sec) => (
              <div
                key={sec.id}
                className="p-3.5 rounded-xl bg-zinc-50 dark:bg-zinc-950 border border-zinc-200 dark:border-zinc-800 flex items-start justify-between gap-3"
              >
                <div>
                  <div className="text-xs font-semibold">{sec.title}</div>
                  <p className="text-xs text-zinc-600 dark:text-zinc-400 whitespace-pre-wrap mt-1">{sec.content}</p>
                </div>
                <button
                  onClick={() =>
                    setBible({
                      ...bible,
                      customSections: bible.customSections!.filter((s) => s.id !== sec.id),
                    })
                  }
                  className="p-1.5 text-zinc-400 hover:text-red-500"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};
