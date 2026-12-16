// SPDX-License-Identifier: MPL-2.0
"use client";

import { useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import contract from "../../../server/contract.json";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowDown, ArrowUp, ChevronDown, Globe, Plus, Sparkles, Trash2, Waypoints, X } from "lucide-react";
import {
  ACTIONS,
  FIELD_ORDER,
  FIELDS,
  MAX_CONDITIONS,
  MAX_RULES,
  newCondition,
  newRule,
  PRESETS,
  PROFILES,
  previewRule,
  ruleError,
  type CondDraft,
  type FieldId,
  type RuleDraft,
} from "./rules";

const inputCls =
  "kz-mono h-10 sm:h-9 min-w-0 rounded-md border border-[var(--kz-hairline)] bg-white/[0.03] px-2.5 text-[12.5px] text-[var(--kz-mist)] outline-none transition-colors placeholder:text-[var(--kz-smoke)] focus:border-[rgba(255,99,99,0.45)]";

function Select({
  value,
  onChange,
  options,
  label,
  className = "",
}: {
  value: string;
  onChange: (v: string) => void;
  options: { id: string; label: string }[];
  label: string;
  className?: string;
}) {
  return (
    <span className={`relative inline-flex ${className}`}>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={label}
        className={`${inputCls} w-full cursor-pointer appearance-none pr-7`}
      >
        {options.map((o) => (
          <option key={o.id} value={o.id} className="bg-[#111214] text-[var(--kz-mist)]">
            {o.label}
          </option>
        ))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--kz-smoke)]" />
    </span>
  );
}

function ConditionRow({
  c,
  onChange,
  onRemove,
}: {
  c: CondDraft;
  onChange: (c: CondDraft) => void;
  onRemove: () => void;
}) {
  const meta = FIELDS[c.field];
  const setField = (field: string) => {
    const fresh = newCondition(field as FieldId);
    onChange({ ...fresh, id: c.id });
  };
  const showValue = meta.kind !== "none" && !(c.field === "param" && c.op === "exists");

  return (
    <div className="flex flex-col items-stretch gap-1.5 sm:flex-row sm:flex-wrap sm:items-center">
      <Select
        label="Condition"
        value={c.field}
        onChange={setField}
        options={FIELD_ORDER.map((f) => ({ id: f, label: FIELDS[f].label }))}
        className="w-full sm:w-[158px]"
      />
      {c.field === "param" && (
        <input
          value={c.key}
          onChange={(e) => onChange({ ...c, key: e.target.value })}
          placeholder="name"
          aria-label="Parameter name"
          spellCheck={false}
          maxLength={64}
          className={`${inputCls} w-full sm:w-[90px]`}
        />
      )}
      <Select
        label="Operator"
        value={c.op}
        onChange={(op) => onChange({ ...c, op })}
        options={meta.ops}
        className="w-full sm:w-[138px]"
      />
      {showValue &&
        (meta.kind === "select" ? (
          <Select
            label="Value"
            value={c.value}
            onChange={(value) => onChange({ ...c, value })}
            options={meta.options!}
            className="w-full sm:min-w-[155px] sm:flex-1"
          />
        ) : (
          <input
            value={c.value}
            onChange={(e) => onChange({ ...c, value: e.target.value })}
            type={meta.kind === "date" ? "datetime-local" : meta.kind === "number" || meta.kind === "percent" ? "number" : "text"}
            maxLength={contract.maxValue}
            step={meta.kind === "number" || meta.kind === "percent" ? 1 : undefined}
            min={meta.kind === "percent" ? 1 : meta.kind === "number" ? 0 : undefined}
            max={meta.kind === "percent" ? 99 : meta.kind === "number" ? 1_000_000_000 : undefined}
            placeholder={meta.placeholder}
            aria-label="Value"
            spellCheck={false}
            className={`${inputCls} w-full sm:min-w-[108px] sm:flex-1 [color-scheme:dark]`}
          />
        ))}
      {meta.suffix && <span className="kz-mono text-[11px] text-[var(--kz-smoke)]">{meta.suffix}</span>}
      {meta.geo && (
        <span title="Checked by IP lookup (proxycheck.io / ipwho.is)" className="text-[var(--kz-smoke)]">
          <Globe className="h-3.5 w-3.5" />
        </span>
      )}
      <button
        type="button"
        onClick={onRemove}
        className="kz-ghost-btn ml-auto rounded-md p-1"
        aria-label="Remove condition"
      >
        <X className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

function RuleCard({
  r,
  index,
  count,
  error,
  onChange,
  onRemove,
  onMove,
}: {
  r: RuleDraft;
  index: number;
  count: number;
  error: string | null;
  onChange: (r: RuleDraft) => void;
  onRemove: () => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const action = ACTIONS.find((a) => a.id === r.action)!;
  const tag = "kz-mono w-9 shrink-0 pt-1.5 text-[10.5px] font-semibold uppercase tracking-wider";

  return (
    <motion.div
      layout="position"
      initial={{ opacity: 0, filter: "blur(4px)" }}
      animate={{ opacity: 1, filter: "blur(0px)" }}
      exit={{ opacity: 0, transition: { duration: 0.15 } }}
      transition={{ duration: 0.22 }}
      className="kz-inset p-3"
      role="group"
      aria-label={`Rule ${index + 1}`}
    >
        <div className="mb-2 flex items-center justify-end gap-1">
          <span className="kz-mono mr-auto px-1 text-[10.5px] text-[var(--kz-smoke)]">Rule #{index + 1}</span>
          <button
            type="button"
            disabled={index === 0}
            onClick={() => onMove(-1)}
            className="kz-ghost-btn rounded-md p-1 disabled:opacity-30"
            aria-label="Move rule up"
          >
            <ArrowUp className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={index === count - 1}
            onClick={() => onMove(1)}
            className="kz-ghost-btn rounded-md p-1 disabled:opacity-30"
            aria-label="Move rule down"
          >
            <ArrowDown className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={onRemove}
            className="kz-ghost-btn rounded-md p-1 hover:text-red-400"
            aria-label="Delete rule"
          >
            <Trash2 className="h-3.5 w-3.5" />
          </button>
        </div>
      <div className="flex flex-col gap-2 sm:flex-row">
        <span className={`${tag} text-[var(--kz-coral)]`}>if</span>
        <div className="min-w-0 flex-1 space-y-1.5">
          {r.when.length === 0 && (
            <p className="kz-mono pt-1.5 text-[12px] text-[var(--kz-ash)]">
              Always · this rule applies to every remaining visitor.
            </p>
          )}
          {r.when.map((c, k) => (
            <div key={c.id}>
              {k > 0 && <span className="kz-mono mb-1 block text-[10px] uppercase text-[var(--kz-smoke)]">and</span>}
              <ConditionRow
                c={c}
                onChange={(nc) => onChange({ ...r, when: r.when.map((x) => (x.id === c.id ? nc : x)) })}
                onRemove={() => onChange({ ...r, when: r.when.filter((x) => x.id !== c.id) })}
              />
            </div>
          ))}
          {r.when.length < MAX_CONDITIONS && (
            <button
              type="button"
              onClick={() => onChange({ ...r, when: [...r.when, newCondition()] })}
              className="kz-mono flex cursor-pointer items-center gap-1 pt-0.5 text-[11.5px] text-[var(--kz-ash)] hover:text-[var(--kz-mist)]"
            >
              <Plus className="h-3 w-3" /> {r.when.length ? "and…" : "add a condition"}
            </button>
          )}
        </div>

      </div>

      <div className="mt-2.5 flex flex-col gap-2 sm:flex-row border-t border-[var(--kz-hairline)] pt-2.5">
        <span className={`${tag} text-emerald-400/90`}>then</span>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5 sm:flex-row sm:flex-wrap">
          <Select
            label="Action"
            value={r.action}
            onChange={(a) => onChange({ ...r, action: a as RuleDraft["action"], password: "" })}
            options={ACTIONS}
            className="w-full sm:w-[188px]"
          />
          {r.action === "notice" || r.action === "block" ? (
            <textarea
              value={r.text}
              onChange={(e) => onChange({ ...r, text: e.target.value })}
              placeholder={action.placeholder}
              maxLength={contract.maxText}
              rows={2}
              aria-label={r.action === "notice" ? "Notice text" : "Block message"}
              className={`${inputCls} h-auto min-h-20 w-full resize-y py-1.5 font-sans sm:min-w-[160px] sm:flex-1`}
            />
          ) : (
            <input
              value={r.action === "redirect" ? r.url : r.password}
              onChange={(e) => onChange({ ...r, ...(r.action === "redirect" ? { url: e.target.value } : { password: e.target.value }) })}
              autoComplete={r.action === "password" ? "new-password" : "off"}
              type={r.action === "password" ? "password" : "text"}
              placeholder={action.placeholder}
              maxLength={r.action === "redirect" ? contract.maxUrlLength : undefined}
              aria-label={action.label}
              spellCheck={false}
              className={`${inputCls} w-full sm:min-w-[160px] sm:flex-1`}
            />
          )}
        </div>
      </div>
      {error && <p className="mt-2 text-xs text-[var(--kz-coral)]" role="status">{error}</p>}
    </motion.div>
  );
}

function Preview({ rules, globalPassword }: { rules: RuleDraft[]; globalPassword: boolean }) {
  const [query, setQuery] = useState("?src=tg");
  const [visits, setVisits] = useState("0");
  return (
    <details className="kz-inset mt-3 p-3 text-xs text-[var(--kz-ash)]">
      <summary className="cursor-pointer text-[var(--kz-mist)]">Preview sample visitors</summary>
      <div className="my-3 grid gap-2 sm:grid-cols-2">
        <label>URL parameters
          <input className={`${inputCls} mt-1 w-full`} value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <label>Prior visits
          <input className={`${inputCls} mt-1 w-full`} value={visits} type="number" min={0} step={1} onChange={(e) => setVisits(e.target.value)} />
        </label>
      </div>
      {globalPassword && <p className="mb-1">The link password is required first.</p>}
      <ul className="space-y-1 break-words" aria-live="polite">
        {PROFILES.map((profile) => (
          <li key={profile.label}>
            <strong>{profile.label}:</strong> {/^\d+$/.test(visits) ? previewRule(rules, profile, query, Number(visits)) : "Enter a whole visit count."}
          </li>
        ))}
      </ul>
    </details>
  );
}

interface RulesProps {
  onClose: () => void;
  rules: RuleDraft[];
  onChange: (rules: RuleDraft[]) => void;
  globalPassword: boolean;
}

// Unmount on cancel so an uncommitted password, URL or rule cannot leak into a later draft.
export function RulesModal({ open, ...props }: RulesProps & { open: boolean }) {
  return open ? <RulesDraft {...props} /> : null;
}

function RulesDraft({ rules: saved, onChange: apply, onClose, globalPassword }: RulesProps) {
  const [rules, onChange] = useState(saved);
  const errors = rules.map((r, i) => ruleError(r, rules.slice(0, i), globalPassword));
  const invalid = errors.findIndex(Boolean);
  const add = (r: RuleDraft) => onChange((prev) => (prev.length < MAX_RULES ? [...prev, r] : prev));
  const move = (i: number, dir: -1 | 1) =>
    onChange((prev) => {
      const next = [...prev];
      const j = i + dir;
      if (j < 0 || j >= next.length) return prev;
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });

  return (
    <Dialog
      label="Link rules"
      onClose={onClose}
      className="items-end justify-center backdrop:backdrop-blur-sm sm:items-center sm:p-4"
    >
          <motion.div
            initial={{ y: 24, opacity: 0, scale: 0.98 }}
            animate={{ y: 0, opacity: 1, scale: 1 }}
            exit={{ y: 16, opacity: 0 }}
            transition={{ duration: 0.24, ease: [0.22, 1, 0.36, 1] }}
            className="flex max-h-[92dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-2xl border border-[var(--kz-hairline-strong)] bg-[#0c0d0f] shadow-[0_24px_80px_rgba(0,0,0,0.6)] sm:rounded-2xl"
          >
            {/* header */}
            <div className="flex shrink-0 items-start justify-between gap-3 border-b border-[var(--kz-hairline)] px-4 py-2 sm:px-5 sm:py-4">
              <div>
                <p className="flex items-center gap-2 text-[16px] font-medium text-[var(--kz-mist)]">
                  <Waypoints className="h-4 w-4 text-[var(--kz-coral)]" />
                  Link rules
                </p>
                <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--kz-smoke)] [@media(max-height:500px)]:hidden">
                  Decide who goes where. Rules are checked top to bottom — the first one that fits
                  wins. Everyone else simply opens your link.
                </p>
              </div>
              <button type="button" onClick={onClose} className="kz-ghost-btn rounded-lg p-1.5" aria-label="Discard changes and close">
                <X className="h-4 w-4" />
              </button>
            </div>

            {/* body */}
            <div className="kz-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 sm:px-5 sm:py-4">
              {rules.length === 0 ? (
                <>
                  <p className="kz-mono mb-2.5 text-[11px] uppercase tracking-wider text-[var(--kz-smoke)]">
                    Pick a scenario
                  </p>
                  <div className="grid gap-2 sm:grid-cols-2">
                    {PRESETS.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => add(p.make())}
                        className="kz-inset group cursor-pointer px-3.5 py-3 text-left transition-colors hover:bg-white/[0.05]"
                      >
                        <p className="text-[13.5px] font-medium text-[var(--kz-mist)] group-hover:text-white">
                          {p.label}
                        </p>
                        <p className="mt-0.5 text-[12px] text-[var(--kz-smoke)]">{p.desc}</p>
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => add(newRule({ when: [newCondition()] }))}
                    className="kz-mono mt-3 flex cursor-pointer items-center gap-1.5 text-[12px] text-[var(--kz-ash)] hover:text-[var(--kz-mist)]"
                  >
                    <Plus className="h-3.5 w-3.5 text-[var(--kz-coral)]" /> or build your own rule
                  </button>
                </>
              ) : (
                <>
                  <div className="space-y-2">
                    <AnimatePresence initial={false}>
                      {rules.map((r, i) => (
                        <RuleCard
                          key={r.id}
                          r={r}
                          index={i}
                          count={rules.length}
                          error={errors[i]}
                          onChange={(nr) => onChange((prev) => prev.map((x) => (x.id === r.id ? nr : x)))}
                          onRemove={() => onChange((prev) => prev.filter((x) => x.id !== r.id))}
                          onMove={(dir) => move(i, dir)}
                        />
                      ))}
                    </AnimatePresence>
                  </div>

                  {invalid < 0 && <Preview rules={rules} globalPassword={globalPassword} />}
                  {rules.length < MAX_RULES && (
                    <div className="mt-3">
                      <button
                        type="button"
                        onClick={() => add(newRule({ when: [newCondition()] }))}
                        className="kz-inset flex w-full cursor-pointer items-center gap-2 border border-dashed border-[var(--kz-hairline-strong)] px-3 py-2.5 text-left text-[13px] text-[var(--kz-smoke)] transition-colors hover:text-[var(--kz-ash)]"
                      >
                        <Plus className="h-3.5 w-3.5 text-[var(--kz-coral)]" />
                        Add a rule
                      </button>
                      <div className="mt-2 flex flex-wrap items-center gap-1.5">
                        <Sparkles className="h-3 w-3 text-[var(--kz-smoke)]" />
                        {PRESETS.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            title={p.desc}
                            onClick={() => add(p.make())}
                            className="kz-mono cursor-pointer rounded-full border border-[var(--kz-hairline)] bg-white/[0.02] px-2.5 py-1 text-[11px] text-[var(--kz-ash)] transition-colors hover:border-[rgba(255,99,99,0.4)] hover:text-[var(--kz-mist)]"
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--kz-hairline)] px-3 py-2 sm:px-5 sm:py-3">
              <span className="kz-mono flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-[var(--kz-smoke)]">
                {rules.some((r) => r.when.some((c) => FIELDS[c.field].geo)) && (
                  <span className="flex items-center gap-1"><Globe className="h-3 w-3" /> IP lookup if enabled</span>
                )}
                {invalid >= 0 ? `Check rule #${invalid + 1}` : `${rules.length}/${MAX_RULES} rules`}
              </span>
              <div className="ml-auto flex flex-wrap items-center justify-end gap-2 text-xs">
                {rules.length > 0 && (
                  <button type="button" onClick={() => onChange([])} className="kz-ghost-btn rounded-lg px-2 py-2">
                    Clear all
                  </button>
                )}
                <button type="button" onClick={onClose} className="kz-ghost-btn rounded-lg px-2 py-2">Cancel</button>
                <button
                  type="button"
                  disabled={invalid >= 0}
                  onClick={() => {
                    if (invalid >= 0) return;
                    apply(rules);
                    onClose();
                  }}
                  className="kz-cta flex h-9 items-center rounded-[9px] px-4 text-[13px] disabled:cursor-not-allowed disabled:opacity-60"
                >
                  Apply rules
                </button>
              </div>
            </div>
          </motion.div>
    </Dialog>
  );
}
