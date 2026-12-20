import React, { useState } from 'react';
import { ArrowLeft, ArrowRight, CheckCircle2, Info, ShieldCheck, Sparkles } from 'lucide-react';
import { AIProviderId } from '../../types';
import {
  CONNECT_GOALS,
  ConnectGoalId,
  GENERAL_API_COST_WARNING,
  recommendProvidersForGoal,
} from '../../services/ai/providerAdapters';

interface HelpMeChoosePanelProps {
  onSelectProvider: (providerId: AIProviderId) => void;
  onBack: () => void;
}

export const HelpMeChoosePanel: React.FC<HelpMeChoosePanelProps> = ({
  onSelectProvider,
  onBack,
}) => {
  const [selectedGoal, setSelectedGoal] = useState<ConnectGoalId>('writing-quality');
  const activeGoal = CONNECT_GOALS.find((g) => g.id === selectedGoal) || CONNECT_GOALS[0];
  const recommendations = recommendProvidersForGoal(selectedGoal);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="min-h-[44px] px-3 py-2 rounded-xl border border-zinc-200 dark:border-zinc-700 text-xs font-medium text-zinc-700 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 inline-flex items-center gap-1.5"
        >
          <ArrowLeft className="w-4 h-4" /> Back to Connect Your AI
        </button>
      </div>

      <div>
        <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-indigo-700 dark:text-indigo-400 mb-1">
          <Sparkles className="w-3.5 h-3.5" /> Guided Selector
        </div>
        <h3 className="font-display text-lg font-semibold text-zinc-900 dark:text-zinc-100">
          What matters most for your writing right now?
        </h3>
        <p className="text-sm text-zinc-600 dark:text-zinc-400 mt-1">
          Pick a priority below. Recommendations are based strictly on verified technical capabilities—never invented pricing or free-tier claims.
        </p>
      </div>

      {/* Goal Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {CONNECT_GOALS.map((goal) => {
          const isSelected = goal.id === selectedGoal;
          return (
            <button
              key={goal.id}
              type="button"
              onClick={() => setSelectedGoal(goal.id)}
              aria-pressed={isSelected}
              className={`min-h-[84px] p-4 rounded-2xl text-left border transition-colors ${
                isSelected
                  ? 'border-indigo-500 bg-indigo-50/80 dark:bg-indigo-950/50 text-zinc-900 dark:text-zinc-100'
                  : 'border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:bg-zinc-50 dark:hover:bg-zinc-800/60 text-zinc-800 dark:text-zinc-200'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <span className="text-sm font-semibold">{goal.title}</span>
                {isSelected && (
                  <CheckCircle2 className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0 mt-0.5" />
                )}
              </div>
              <p className="text-xs text-zinc-600 dark:text-zinc-400 mt-1 leading-relaxed">
                {goal.subtitle}
              </p>
            </button>
          );
        })}
      </div>

      {/* Goal cost disclaimer */}
      <div className="rounded-xl border border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30 p-3 flex items-start gap-2.5 text-xs text-amber-950 dark:text-amber-200">
        <Info className="w-4 h-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
        <div>
          <span className="font-semibold">{activeGoal.title}:</span> {activeGoal.costNotice}
        </div>
      </div>

      {/* Recommended Providers */}
      <div className="space-y-2.5">
        <h4 className="text-xs font-semibold text-zinc-500 dark:text-zinc-400 uppercase tracking-wide">
          Matching Providers ({recommendations.length})
        </h4>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {recommendations.map(({ adapter, reason }) => (
            <div
              key={adapter.id}
              className="rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 flex flex-col justify-between gap-3"
            >
              <div className="space-y-2">
                <div className="flex items-center gap-3">
                  <div
                    className={`w-10 h-10 rounded-xl font-bold text-xs flex items-center justify-center shrink-0 ${adapter.badgeColorClass}`}
                    aria-hidden="true"
                  >
                    {adapter.monogram}
                  </div>
                  <div className="min-w-0">
                    <div className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                      {adapter.name}
                    </div>
                    <div className="text-xs text-zinc-500 dark:text-zinc-400 truncate">
                      {adapter.oauth.supported
                        ? 'OAuth PKCE or API key'
                        : adapter.requiresKey
                        ? 'Personal API key'
                        : adapter.authMethod === 'local-no-key'
                        ? 'Local on your computer'
                        : 'Custom endpoint'}
                    </div>
                  </div>
                </div>
                <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">{reason}</p>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400">{adapter.costDisclosure}</p>
              </div>
              <button
                type="button"
                onClick={() => onSelectProvider(adapter.id)}
                className="w-full min-h-[44px] px-4 py-2 rounded-xl bg-indigo-700 hover:bg-indigo-800 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5"
              >
                Connect {adapter.shortName} <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          ))}
        </div>
      </div>

      <div className="text-[11px] text-zinc-500 dark:text-zinc-400 flex items-start gap-2 pt-1">
        <ShieldCheck className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5" />
        <span>{GENERAL_API_COST_WARNING}</span>
      </div>
    </div>
  );
};
