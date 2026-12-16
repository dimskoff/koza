// SPDX-License-Identifier: MPL-2.0
"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, ChevronDown, CircleAlert, Eye, GitFork, Plus, Trash2, X, type LucideIcon } from "lucide-react";
import { Dialog } from "@/components/ui/dialog";
import contract from "../../../server/contract.json";
import {
  ACTIONS, FIELD_ORDER, FIELDS, MAX_CONDITIONS, MAX_RULES, PROFILES, draftId, previewRule, ruleIssue,
  type CondDraft, type FieldId, type RuleDraft,
} from "./rules";
import styles from "./RuleEditor.module.css";

type Condition = Omit<CondDraft, "field"> & { field: FieldId | "" };
type Draft = Omit<RuleDraft, "when" | "action"> & { when: Condition[]; action: RuleDraft["action"] | "" };

const emptyCondition = (): Condition => ({ id: draftId(), field: "", key: "", op: "", value: "" });
const emptyRule = (): Draft => ({ id: draftId(), when: [emptyCondition()], action: "", url: "", password: "", text: "" });
const hasField = (c: Condition): c is CondDraft => Boolean(c.field);
const fields = FIELD_ORDER.map((id) => ({ id, label: FIELDS[id].label }));

function missingChoice(r: Draft) {
  if (r.when.some((c) => !c.field)) return "Choose a condition, or remove it to match any visitor.";
  if (r.when.some((c) => !c.op)) return "Choose how to compare the condition.";
  return r.action ? null : "Choose what happens when the rule matches.";
}

function toRule(r: Draft): RuleDraft | null {
  const { action, when } = r;
  return action && when.every(hasField) && when.every((c) => c.op) ? { ...r, action, when } : null;
}

function Select({ label, placeholder, options, value, onChange }: {
  label: string;
  placeholder: string;
  options: { id: string; label: string }[];
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <span className={styles.select}>
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}
        data-blank={!value} className={styles.input}>
        <option value="" disabled>{placeholder}</option>
        {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
      </select>
      <ChevronDown size={16} aria-hidden="true" />
    </span>
  );
}

function IconButton({ label, icon: Icon, onClick, disabled }: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button type="button" className={`kz-ghost-btn ${styles.icon}`} onClick={onClick}
      disabled={disabled} aria-label={label} title={label}>
      <Icon aria-hidden="true" size={17} />
    </button>
  );
}

function ConditionLine({ c, first, update, remove }: {
  c: Condition;
  first: boolean;
  update: (c: Condition) => void;
  remove: () => void;
}) {
  const meta = c.field ? FIELDS[c.field] : null;
  const param = c.field === "param";
  const showValue = meta && meta.kind !== "none" && !(param && c.op === "exists");
  const numeric = meta?.kind === "int" || meta?.kind === "percent";

  return (
    <div className={styles.condition}>
      <span className={styles.keyword}>{first ? "If" : "And"}</span>
      <div className={styles.fields} data-ready={Boolean(meta)} data-param={param} data-value={Boolean(showValue)}>
        <Select label="Condition" placeholder="Choose a condition" value={c.field} options={fields}
          onChange={(choice) => {
            const field = choice as FieldId;
            const ops = FIELDS[field].ops;
            update({ ...c, field, key: "", op: ops.length === 1 ? ops[0].id : "", value: "" });
          }} />
        {param && (
          <input value={c.key} onChange={(e) => update({ ...c, key: e.target.value })}
            placeholder="Parameter name" aria-label="Parameter name" spellCheck={false}
            maxLength={contract.fields.param.maxKeyLength} className={styles.input} />
        )}
        {meta && (
          <Select label="Operator" placeholder="Compare…" value={c.op} options={meta.ops}
            onChange={(op) => update({ ...c, op })} />
        )}
        {showValue && (meta.kind === "enum" ? (
          <Select label="Value" placeholder="Choose a value" value={c.value} options={meta.options!}
            onChange={(value) => update({ ...c, value })} />
        ) : (
          <div className={styles.value}>
            <input value={c.value} onChange={(e) => update({ ...c, value: e.target.value })}
              type={meta.kind === "date" ? "datetime-local" : numeric ? "number" : "text"}
              step={numeric ? 1 : undefined} min={meta.min} max={meta.max} maxLength={contract.maxValue}
              placeholder={meta.placeholder} aria-label="Value" spellCheck={false} className={styles.input} />
            {meta.suffix && <span>{meta.suffix}</span>}
          </div>
        ))}
      </div>
      <IconButton label="Remove condition" icon={X} onClick={remove} />
    </div>
  );
}

function ActionLine({ draft, update }: { draft: Draft; update: (r: Draft) => void }) {
  const action = ACTIONS.find((a) => a.id === draft.action);
  return (
    <div className={styles.action}>
      <span className={styles.keyword}>Then</span>
      <div className={styles.actionFields} data-ready={Boolean(action)}>
        <Select label="Action" placeholder="Choose an action" value={draft.action} options={ACTIONS}
          onChange={(choice) => update({ ...draft, action: choice as Draft["action"], password: "" })} />
        {action && (action.id === "notice" || action.id === "block" ? (
          <textarea value={draft.text} onChange={(e) => update({ ...draft, text: e.target.value })}
            aria-label={action.id === "notice" ? "Notice text" : "Block message"} className={styles.input}
            placeholder={action.placeholder} maxLength={contract.maxText} rows={2} />
        ) : (
          <input value={action.id === "redirect" ? draft.url : draft.password}
            onChange={(e) => update({ ...draft, ...(action.id === "redirect" ? { url: e.target.value } : { password: e.target.value }) })}
            autoComplete={action.id === "password" ? "new-password" : "off"}
            type={action.id === "password" ? "password" : "text"} placeholder={action.placeholder}
            maxLength={action.id === "redirect" ? contract.maxUrlLength : undefined}
            aria-label={action.label} spellCheck={false} className={styles.input} />
        ))}
      </div>
    </div>
  );
}

function describeCondition(c: Condition) {
  if (!c.field) return "Choose a condition";
  const meta = FIELDS[c.field];
  const op = meta.ops.find((o) => o.id === c.op)?.label;
  const hasValue = meta.kind !== "none" && !(c.field === "param" && c.op === "exists");
  const value = meta.options?.find((o) => o.id === c.value)?.label ?? c.value;
  return [meta.label, c.field === "param" && (c.key.trim() || "(name needed)"),
    op, hasValue && (value.trim() || "(value needed)"), hasValue && value.trim() && meta.suffix]
    .filter(Boolean).join(" ");
}

function RuleSummary({ draft }: { draft: Draft }) {
  const action = ACTIONS.find((a) => a.id === draft.action);
  return (
    <div className={styles.summary}>
      {draft.when.length ? draft.when.map((c, i) => (
        <p key={c.id}><span>{i === 0 ? "If" : "And"}</span> {describeCondition(c)}</p>
      )) : <p><span>If</span> Any remaining visitor</p>}
      <p><span>Then</span><span className={styles.summaryAction}>
        {action?.label ?? "Choose an action"}
        {action?.id === "redirect" && draft.url.trim() && <span className={styles.target}> {draft.url.trim()}</span>}
      </span></p>
    </div>
  );
}

function RuleEntry({ draft, index, count, editing, scratch, issue, update, toggle, remove, move }: {
  draft: Draft;
  index: number;
  count: number;
  editing: boolean;
  scratch: boolean;
  issue?: string;
  update: (r: Draft) => void;
  toggle: () => void;
  remove: () => void;
  move: (dir: -1 | 1) => void;
}) {
  const title = useId();
  const editor = useId();
  const error = useId();
  const flow = useRef<HTMLDivElement>(null);
  const nextStep = useRef<number | null>(null);
  useLayoutEffect(() => {
    const i = nextStep.current;
    if (i === null) return;
    nextStep.current = null;
    flow.current?.querySelectorAll<HTMLSelectElement>('[aria-label="Condition"], [aria-label="Action"]')[i]?.focus();
  });
  return (
    <li className={styles.item}>
      <section role="group" aria-labelledby={title} aria-describedby={issue ? error : undefined} tabIndex={-1}
        className={styles.rule} data-rule={draft.id}>
        <div className={styles.ruleHeader}>
          <h3 id={title}>Rule {index + 1}</h3>
          {!scratch && (
            <div className={styles.ruleTools}>
              {count > 1 && <>
                <IconButton label="Move rule up" icon={ArrowUp} disabled={index === 0} onClick={() => move(-1)} />
                <IconButton label="Move rule down" icon={ArrowDown} disabled={index === count - 1} onClick={() => move(1)} />
              </>}
              <button type="button" className={`kz-ghost-btn ${styles.edit}`} aria-expanded={editing}
                aria-controls={editor} aria-label={editing ? "Done editing" : `Edit rule ${index + 1}`} onClick={toggle}>
                {editing ? "Done" : "Edit"}
              </button>
              <IconButton label={`Remove rule ${index + 1}`} icon={Trash2} onClick={remove} />
            </div>
          )}
        </div>

        <div id={editor} hidden={!editing} ref={flow}>
          {editing && (
            <div className={styles.flow}>
              {draft.when.length === 0 && (
                <p className={styles.always}><span className={styles.keyword}>If</span> Any remaining visitor</p>
              )}
              {draft.when.map((c, i) => (
                <ConditionLine key={c.id} c={c} first={i === 0}
                  update={(next) => update({ ...draft, when: draft.when.map((x) => x.id === c.id ? next : x) })}
                  remove={() => {
                    nextStep.current = i;
                    update({ ...draft, when: draft.when.filter((x) => x.id !== c.id) });
                  }} />
              ))}
              {draft.when.length < MAX_CONDITIONS && (
                <button type="button" className={`kz-ghost-btn ${styles.addCondition}`} onClick={() => {
                  nextStep.current = draft.when.length;
                  update({ ...draft, when: [...draft.when, emptyCondition()] });
                }}>
                  <Plus size={16} aria-hidden="true" /> Add condition
                </button>
              )}
              {draft.when.some((c) => c.field && FIELDS[c.field].geo) &&
                <p className={styles.geo}>Uses an IP lookup if enabled on this server.</p>}
              <ActionLine draft={draft} update={update} />
            </div>
          )}
        </div>
        {!editing && <RuleSummary draft={draft} />}
        {issue && (
          <p className={styles.issue} id={error} role="status">
            <CircleAlert aria-hidden="true" size={16} />
            <span>{issue.replace(/^rule \d+: /i, "")}</span>
          </p>
        )}
      </section>
    </li>
  );
}

function Preview({ rules, globalPassword }: { rules: RuleDraft[]; globalPassword: boolean }) {
  const [query, setQuery] = useState("");
  const [visits, setVisits] = useState("0");
  return (
    <details className={styles.preview}>
      <summary>
        <Eye size={16} aria-hidden="true" /> Preview sample visitors
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      <div className={styles.previewInputs}>
        <label>URL parameters
          <input className={styles.input} value={query} placeholder="?src=example" onChange={(e) => setQuery(e.target.value)} />
        </label>
        <label>Prior visits
          <input className={styles.input} value={visits} type="number" min={0} step={1} onChange={(e) => setVisits(e.target.value)} />
        </label>
      </div>
      {globalPassword && <p className="mb-2">The link password is required first.</p>}
      <ul className={styles.results} aria-live="polite">
        {PROFILES.map((profile) => (
          <li key={profile.label}>
            <strong>{profile.label}</strong>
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
  const [rules, setRules] = useState<Draft[]>(saved);
  const [scratch, setScratch] = useState(emptyRule);
  const [editing, setEditing] = useState<string | null>(null);
  const [checked, setChecked] = useState<string | null>(null);
  const [focusTarget, setFocusTarget] = useState<{ id: string; field?: "Condition" } | null>(null);
  const body = useRef<HTMLDivElement>(null);

  // The initial blank editor is not part of the list until an explicit field change.
  const entries = rules.length ? rules : [scratch];
  const typed = rules.map(toRule);
  const complete = typed.every((r) => r !== null) ? typed : null;
  const problem = complete ? ruleIssue(complete, globalPassword) : null;
  const incomplete = typed.findIndex((r) => r === null);
  const invalid = incomplete < 0 ? problem?.index ?? -1 : incomplete;
  const canApply = complete !== null && problem === null && (rules.length > 0 || saved.length > 0);

  // Focus the committed controls, not on a delayed frame that can steal the first keystroke.
  useLayoutEffect(() => {
    if (!focusTarget) return;
    const group = body.current?.querySelector<HTMLElement>(`[data-rule="${focusTarget.id}"]`);
    const field = focusTarget.field;
    const target = (field && group?.querySelector<HTMLElement>('[aria-label="Condition"], [aria-label="Action"]')) || group;
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "nearest" });
  }, [focusTarget]);
  const focus = (id: string, field?: "Condition") => setFocusTarget({ id, field });

  const add = () => {
    const fresh = emptyRule();
    setRules((prev) => [...prev, fresh]);
    setEditing(fresh.id);
    focus(fresh.id, "Condition");
  };
  const remove = (i: number) => {
    const next = rules.filter((_, n) => n !== i);
    setRules(next);
    if (editing === rules[i].id) setEditing(null);
    const target = next[Math.min(i, next.length - 1)];
    if (target) focus(target.id);
    else {
      const blank = emptyRule();
      setScratch(blank);
      focus(blank.id, "Condition");
    }
  };
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    setRules((prev) => {
      if (j < 0 || j >= prev.length) return prev;
      const next = [...prev];
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
    focus(rules[i].id);
  };
  return (
    <Dialog label="Link rules" onClose={onClose}
      className={`${styles.overlay} items-end justify-center sm:items-center sm:p-4 backdrop:backdrop-blur-sm`}>
      <div className={styles.panel}>
        <header className={styles.header}>
          <div className={styles.title}>
            <GitFork className="rotate-90 text-[var(--kz-coral)]" size={20} aria-hidden="true" />
            <h2>Link rules</h2>
            <IconButton label="Discard changes and close" icon={X} onClick={onClose} />
          </div>
          <p>The first matching rule wins. If none match, the original link opens.</p>
        </header>

        <div className={`kz-scroll ${styles.body}`} ref={body}>
          <ol className={styles.rules} aria-label="Rules in priority order">
            {entries.map((draft, i) => {
              const isScratch = rules.length === 0;
              const open = isScratch || editing === draft.id;
              const local = isScratch ? null : missingChoice(draft);
              const issue = local && (!open || checked === draft.id) ? local : problem?.index === i ? problem.message : undefined;
              return (
                <RuleEntry key={draft.id} draft={draft} index={i} count={rules.length}
                  scratch={isScratch} editing={open} issue={issue}
                  update={(next) => {
                    if (isScratch) {
                      setRules([next]);
                      setEditing(next.id);
                    } else setRules((prev) => prev.map((r) => r.id === draft.id ? next : r));
                  }}
                  toggle={() => {
                    setEditing(open ? null : draft.id);
                    if (!open) focus(draft.id, "Condition");
                  }}
                  remove={() => remove(i)} move={(dir) => move(i, dir)} />
              );
            })}
          </ol>
          {rules.length > 0 && (
            <div className={styles.listActions}>
              {rules.length < MAX_RULES && <button type="button" className={`kz-ghost-btn ${styles.addRule}`} onClick={add}>
                <Plus size={18} aria-hidden="true" /> Add rule
              </button>}
              {rules.length > 1 && <button type="button" className={`kz-ghost-btn ${styles.clear}`} onClick={() => {
                const blank = emptyRule();
                setRules([]);
                setScratch(blank);
                setEditing(null);
                focus(blank.id, "Condition");
              }}>Clear all</button>}
              <span>{rules.length} / {MAX_RULES} rules</span>
            </div>
          )}
          {complete?.length && !problem ? <Preview rules={complete} globalPassword={globalPassword} /> : null}
        </div>

        <footer className={styles.footer}>
          {invalid >= 0 ? (
            <button type="button" className={`kz-ghost-btn ${styles.check}`} onClick={() => {
              const draft = rules[invalid];
              setEditing(draft.id);
              setChecked(draft.id);
              focus(draft.id);
            }}>Check rule {invalid + 1}</button>
          ) : null}
          <button type="button" onClick={onClose} className="kz-ghost-btn">Cancel</button>
          <button type="button" disabled={!canApply} className="kz-cta" onClick={() => {
            if (!canApply) return;
            apply(complete);
            onClose();
          }}>Apply rules</button>
        </footer>
      </div>
    </Dialog>
  );
}
