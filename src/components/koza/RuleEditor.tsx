// SPDX-License-Identifier: MPL-2.0
"use client";

import { useId, useRef, useState } from "react";
import {
  ArrowDown, ArrowUp, Bot, CalendarClock, ChevronDown, ChevronRight,
  CircleAlert, Eye, GitFork, Globe, LayoutGrid, Monitor, MousePointerClick,
  Plus, Route, Shield, Smartphone, Split, TabletSmartphone, Trash2, X, Zap,
  type LucideIcon,
} from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import contract from "../../../server/contract.json";
import {
  ACTIONS, FIELD_ORDER, FIELDS, MAX_CONDITIONS, MAX_RULES, PRESETS, PROFILES,
  newCondition, newRule, previewRule, ruleIssue,
  type CondDraft, type FieldId, type RuleDraft,
} from "./rules";
import styles from "./RuleEditor.module.css";

const presetIcons: Record<string, LucideIcon> = {
  ios: Smartphone, android: TabletSmartphone, bots: Bot, vpn: Shield,
  country: Globe, limit: MousePointerClick, expire: CalendarClock,
  ab: Split, warn: CircleAlert, burst: Zap,
};
const audience = new Set(["ios", "android", "bots", "vpn", "country"]);
const presetSections = [
  { title: "Audience", choices: PRESETS.filter((p) => audience.has(p.id)) },
  { title: "Link behavior", choices: PRESETS.filter((p) => !audience.has(p.id)) },
];

function Presets({ add }: { add: (rule: RuleDraft) => void }) {
  return (
    <div className={styles.presets}>
      {presetSections.map(({ title, choices }) => (
        <section key={title}>
          <h3 className="mb-1 text-[13px] font-medium text-[var(--kz-smoke)]">{title}</h3>
          {choices.map((p) => {
            const Icon = presetIcons[p.id] ?? Route;
            return (
              <button type="button" className={styles.choice} key={p.id} onClick={() => add(p.make())}>
                <Icon size={18} strokeWidth={1.7} aria-hidden="true" />
                <span>
                  <span className="block font-medium">{p.label}</span>
                  <span className="mt-0.5 block text-[13px] leading-[1.35] text-[var(--kz-smoke)]">{p.desc}</span>
                </span>
              </button>
            );
          })}
        </section>
      ))}
    </div>
  );
}

function Select({
  value, onChange, options, label,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { id: string; label: string }[];
  label: string;
}) {
  return (
    <span className="relative block min-w-0">
      <select value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} className={styles.input}>
        {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
      <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-3 top-1/2 size-4 -translate-y-1/2 text-[var(--kz-smoke)]" />
    </span>
  );
}

function IconButton({
  label, icon: Icon, onClick, disabled,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button type="button" className="kz-ghost-btn grid size-11 shrink-0 place-items-center disabled:opacity-30"
      disabled={disabled} onClick={onClick} aria-label={label} title={label}>
      <Icon aria-hidden="true" size={17} />
    </button>
  );
}

function ConditionRow({
  c, first, onChange, onRemove,
}: {
  c: CondDraft;
  first: boolean;
  onChange: (c: CondDraft) => void;
  onRemove: () => void;
}) {
  const meta = FIELDS[c.field];
  const param = c.field === "param";
  const showValue = meta.kind !== "none" && !(param && c.op === "exists");
  const numeric = meta.kind === "int" || meta.kind === "percent";

  return (
    <div className={styles.row}>
      <span className={styles.step}>{first ? "If" : "And"}</span>
      <div className={styles.condition} data-param={param} data-value={showValue}>
        <Select label="Condition" value={c.field} options={FIELD_ORDER.map((f) => ({ id: f, label: FIELDS[f].label }))}
          onChange={(field) => onChange({ ...newCondition(field as FieldId), id: c.id })} />
        {param && (
          <input value={c.key} onChange={(e) => onChange({ ...c, key: e.target.value })}
            placeholder="name" aria-label="Parameter name" spellCheck={false}
            maxLength={contract.fields.param.maxKeyLength} className={styles.input} />
        )}
        <Select label="Operator" value={c.op} options={meta.ops} onChange={(op) => onChange({ ...c, op })} />
        {showValue && (meta.kind === "enum" ? (
          <Select label="Value" value={c.value} options={meta.options!} onChange={(value) => onChange({ ...c, value })} />
        ) : (
          <div className={styles.value}>
            <input value={c.value} onChange={(e) => onChange({ ...c, value: e.target.value })}
              type={meta.kind === "date" ? "datetime-local" : numeric ? "number" : "text"}
              step={numeric ? 1 : undefined} min={meta.min} max={meta.max} maxLength={contract.maxValue}
              placeholder={meta.placeholder} aria-label="Value" spellCheck={false} className={styles.input} />
            {meta.suffix && <span className="shrink-0 text-[13px] text-[var(--kz-ash)]">{meta.suffix}</span>}
          </div>
        ))}
        <IconButton icon={X} onClick={onRemove} label="Remove condition" />
      </div>
    </div>
  );
}

function RuleCard({
  r, index, count, error, onChange, onRemove, onMove,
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
  const errorId = useId();
  const flow = useRef<HTMLDivElement>(null);
  const focusStep = (index: number) => requestAnimationFrame(() => {
    flow.current?.querySelectorAll<HTMLSelectElement>('[aria-label="Condition"], [aria-label="Action"]')[index]?.focus();
  });
  return (
    <section className={styles.rule} role="group" aria-label={`Rule ${index + 1}`}
      tabIndex={-1} aria-describedby={error ? errorId : undefined}>
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-[16px] font-semibold tracking-tight">Rule {index + 1}</h3>
        <div className="-mr-2 flex">
          {count > 1 && (
            <>
              <IconButton icon={ArrowUp} disabled={index === 0} onClick={() => onMove(-1)} label="Move rule up" />
              <IconButton icon={ArrowDown} disabled={index === count - 1} onClick={() => onMove(1)} label="Move rule down" />
            </>
          )}
          <IconButton icon={Trash2} onClick={onRemove} label="Delete rule" />
        </div>
      </div>

      <div className={styles.flow} ref={flow}>
        {r.when.length === 0 && (
          <div className={styles.row}>
            <span className={styles.step}>If</span>
            <p className="flex items-center text-[var(--kz-ash)]">Always · this rule applies to every remaining visitor.</p>
          </div>
        )}
        {r.when.map((c, i) => (
          <ConditionRow key={c.id} c={c} first={i === 0}
            onChange={(nc) => onChange({ ...r, when: r.when.map((x) => (x.id === c.id ? nc : x)) })}
            onRemove={() => {
              onChange({ ...r, when: r.when.filter((x) => x.id !== c.id) });
              focusStep(i);
            }} />
        ))}
        {r.when.length < MAX_CONDITIONS && (
          <button type="button" className={styles.addCondition} onClick={() => {
            onChange({ ...r, when: [...r.when, newCondition()] });
            focusStep(r.when.length);
          }}>
            <Plus size={16} aria-hidden="true" /> Add condition
          </button>
        )}
        <div className={styles.row}>
          <span className={styles.step}>Then</span>
          <div className={styles.action}>
            <Select label="Action" value={r.action} options={ACTIONS}
              onChange={(a) => onChange({ ...r, action: a as RuleDraft["action"], password: "" })} />
            {r.action === "notice" || r.action === "block" ? (
              <textarea value={r.text} onChange={(e) => onChange({ ...r, text: e.target.value })}
                placeholder={action.placeholder} maxLength={contract.maxText} rows={2}
                aria-label={r.action === "notice" ? "Notice text" : "Block message"} className={styles.input} />
            ) : (
              <input value={r.action === "redirect" ? r.url : r.password}
                onChange={(e) => onChange({ ...r, ...(r.action === "redirect" ? { url: e.target.value } : { password: e.target.value }) })}
                autoComplete={r.action === "password" ? "new-password" : "off"}
                type={r.action === "password" ? "password" : "text"} placeholder={action.placeholder}
                maxLength={r.action === "redirect" ? contract.maxUrlLength : undefined}
                aria-label={action.label} spellCheck={false} className={styles.input} />
            )}
          </div>
        </div>
      </div>
      {r.when.some((c) => FIELDS[c.field].geo) && (
        <p className="mt-3 flex items-center gap-2 text-[13px] text-[var(--kz-ash)]">
          <Globe aria-hidden="true" size={15} /> IP lookup if enabled
        </p>
      )}
      {error && (
        <p className="mt-3 flex items-start gap-2 text-[13px] text-[var(--kz-coral)]" id={errorId} role="status">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
          <span className="first-letter:uppercase">{error.replace(/^rule \d+: /i, "")}</span>
        </p>
      )}
    </section>
  );
}

function Preview({ rules, globalPassword }: { rules: RuleDraft[]; globalPassword: boolean }) {
  const [query, setQuery] = useState("?src=tg");
  const [visits, setVisits] = useState("0");
  return (
    <details className={styles.preview}>
      <summary>
        <Eye size={17} aria-hidden="true" />
        <span>Preview sample visitors</span>
        <ChevronDown size={16} className="ml-auto" aria-hidden="true" />
      </summary>
      <div className="my-3 grid gap-3 sm:grid-cols-2">
        <label>URL parameters
          <input className={styles.input} value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        <label>Prior visits
          <input className={styles.input} value={visits} type="number" min={0} step={1} onChange={(e) => setVisits(e.target.value)} />
        </label>
      </div>
      {globalPassword && <p className="mb-2">The link password is required first.</p>}
      <ul className="space-y-2 pb-2 [overflow-wrap:anywhere]" aria-live="polite">
        {PROFILES.map((profile) => (
          <li key={profile.label} className="flex flex-col gap-1 sm:flex-row sm:gap-3">
            <span className="flex shrink-0 items-center gap-2 text-[var(--kz-mist)] sm:w-43">
              {profile.device === "mobile" ? <Smartphone size={15} aria-hidden="true" /> : <Monitor size={15} aria-hidden="true" />}
              {profile.label}
            </span>
            <span>{/^\d+$/.test(visits) ? previewRule(rules, profile, query, Number(visits)) : "Enter a whole visit count."}</span>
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
  const [showPresets, setShowPresets] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const presetsId = useId();
  const issue = ruleIssue(rules, globalPassword);
  const invalid = issue?.index ?? -1;

  // Keep the user at the edited rule after inserting or reordering a long stack.
  const focusRule = (index: number) => requestAnimationFrame(() => {
    const cards = body.current?.querySelectorAll<HTMLElement>('[role="group"]');
    const target = cards?.[index] ?? body.current?.querySelector("button");
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  });
  const add = (r: RuleDraft) => {
    setShowPresets(false);
    onChange((prev) => (prev.length < MAX_RULES ? [...prev, r] : prev));
    focusRule(rules.length);
  };
  const custom = () => add(newRule({ when: [newCondition()] }));
  const remove = (index: number) => {
    if (rules.length === 1) setShowPresets(false);
    onChange((prev) => prev.filter((_, i) => i !== index));
    focusRule(Math.min(index, rules.length - 2));
  };
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    onChange((prev) => {
      const next = [...prev];
      if (j < 0 || j >= next.length) return prev;
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
    focusRule(j);
  };
  return (
    <Dialog label="Link rules" onClose={onClose}
      className="items-end justify-center backdrop:backdrop-blur-sm sm:items-center sm:p-4">
      <div className={styles.panel}>
        <header className={styles.header}>
          <div className="flex min-h-11 items-center gap-2.5">
            <GitFork className="rotate-90 text-[var(--kz-coral)]" size={21} aria-hidden="true" />
            <h2 className="text-xl font-semibold tracking-tight">Link rules</h2>
            {invalid >= 0 ? (
              <button type="button" className={styles.check} onClick={() => focusRule(invalid)}>
                Check rule #{invalid + 1}
              </button>
            ) : (
              <span className="text-[13px] text-[var(--kz-smoke)]">
                {rules.length} / {MAX_RULES}<span className="sr-only"> rules</span>
              </span>
            )}
            <IconButton label="Discard changes and close" icon={X} onClick={onClose} />
          </div>
          <p>The first matching rule wins. Everyone else opens the original link.</p>
        </header>

        <div className={`kz-scroll ${styles.body}`} ref={body}>
          {rules.length === 0 ? (
            <>
              <button type="button" onClick={custom} className={styles.custom}>
                <Plus size={19} aria-hidden="true" />
                <span>build your own rule</span>
                <ChevronRight className="ml-auto" size={18} aria-hidden="true" />
              </button>
              <Presets add={add} />
            </>
          ) : (
            <>
              {rules.map((r, i) => (
                <RuleCard key={r.id} r={r} index={i} count={rules.length}
                  error={issue?.index === i ? issue.message : null}
                  onChange={(nr) => onChange((prev) => prev.map((x) => (x.id === r.id ? nr : x)))}
                  onRemove={() => remove(i)} onMove={(dir) => move(i, dir)} />
              ))}
              {rules.length < MAX_RULES && (
                <div className={styles.actions}>
                  <button type="button" onClick={custom}>
                    <Plus size={17} aria-hidden="true" /> Add a rule
                  </button>
                  <button type="button" aria-expanded={showPresets} aria-controls={presetsId}
                    onClick={() => {
                      setShowPresets(!showPresets);
                      if (!showPresets) requestAnimationFrame(() => document.getElementById(presetsId)?.scrollIntoView({ block: "nearest" }));
                    }}>
                    <LayoutGrid size={16} aria-hidden="true" /> Presets
                  </button>
                </div>
              )}
              <div id={presetsId} hidden={!showPresets}>
                {showPresets && <Presets add={add} />}
              </div>
              {invalid < 0 && <Preview rules={rules} globalPassword={globalPassword} />}
            </>
          )}
        </div>

        <footer className={styles.footer}>
          {rules.length > 0 && (
            <button type="button" onClick={() => { onChange([]); setShowPresets(false); focusRule(0); }}
              className="kz-ghost-btn mr-auto">Clear all</button>
          )}
          <button type="button" onClick={onClose} className="kz-ghost-btn">Cancel</button>
          <button type="button" disabled={invalid >= 0} onClick={() => {
            if (invalid >= 0) return;
            apply(rules);
            onClose();
          }} className="kz-cta disabled:opacity-60">Apply rules</button>
        </footer>
      </div>
    </Dialog>
  );
}
