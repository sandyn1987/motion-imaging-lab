import type { Pipeline, Reference, SourceId, Step, StepKind } from '../pipeline/contracts';
import { MAX_STEPS, sourceIds, sources } from '../pipeline/contracts';
import { initialParams, modules, stepKinds } from '../processors/signal';

function refValue(reference?: Reference): string {
  if (!reference) return '';
  return 'source' in reference ? `raw:${reference.source}` : `step:${reference.step}`;
}

interface Props {
  value: Pipeline;
  onChange: (value: Pipeline) => void;
  newId: () => string;
  error?: string;
}

export function PipelineEditor({ value, onChange, newId, error }: Props) {
  const setSteps = (steps: readonly Step[]) => onChange({ ...value, steps });
  const update = (index: number, next: Step) => setSteps(value.steps.map((old, i) => i === index ? next : old));
  const move = (index: number, offset: -1 | 1) => {
    const steps = [...value.steps];
    [steps[index], steps[index + offset]] = [steps[index + offset], steps[index]];
    setSteps(steps);
  };
  return (
    <div className="pipeline-editor">
      <div className="pipeline-fields">
        <label>名前<input type="text" maxLength={40} value={value.name} onChange={(e) => onChange({ ...value, name: e.target.value })} /></label>
        <label>入力信号<select aria-label="入力信号" value={value.source} onChange={(e) => onChange({ ...value, source: e.target.value as SourceId })}>
          {sourceIds.map((id) => <option key={id} value={id}>{sources[id].label} · {sources[id].unit}</option>)}
        </select></label>
      </div>
      {error && <p className="notice error" role="alert">{error}</p>}
      <ol className="pipeline-steps">
        {value.steps.map((step, index) => {
          const module = modules[step.kind];
          const ref = refValue(step.other);
          const earlier = value.steps.slice(0, index);
          const missingStep = step.other && 'step' in step.other && !earlier.some((previous) => ref === `step:${previous.id}`);
          return (
            <li key={step.id}>
              <div className="step-header">
                <label>演算 {index + 1}<select aria-label={`演算 ${index + 1}`} value={step.kind} onChange={(e) => {
                  const kind = e.target.value as StepKind;
                  update(index, { ...step, kind, params: initialParams(kind), other: modules[kind].secondInput ? { source: value.source } : undefined });
                }}>
                  {stepKinds.map((kind) => <option key={kind} value={kind}>{modules[kind].label}</option>)}
                </select></label>
                <div className="step-actions">
                  <button type="button" disabled={index === 0} aria-label={`演算 ${index + 1} を上へ`} onClick={() => move(index, -1)}>↑</button>
                  <button type="button" disabled={index === value.steps.length - 1} aria-label={`演算 ${index + 1} を下へ`} onClick={() => move(index, 1)}>↓</button>
                  <button type="button" aria-label={`演算 ${index + 1} を削除`} onClick={() => setSteps(value.steps.filter((_, i) => index !== i))}>削除</button>
                </div>
              </div>
              <div className="pipeline-fields">
                {module.params.map(({ key, label, min, max, integer }) => (
                  <label key={key}>{label}<input type="number" inputMode={integer ? 'numeric' : 'decimal'}
                    min={min} max={max} step={integer ? 1 : 'any'} value={Number.isFinite(step.params[key]) ? step.params[key] : ''}
                    onChange={(e) => update(index, { ...step, params: { ...step.params, [key]: e.target.valueAsNumber } })} />
                  </label>
                ))}
                {module.secondInput && <label>第2入力<select aria-label="第2入力" value={ref} onChange={(e) => {
                  const option = e.target.value;
                  const raw = sourceIds.find((id) => `raw:${id}` === option);
                  update(index, { ...step, other: raw ? { source: raw } : { step: option.slice(5) } });
                }}>
                  {missingStep && <option value={ref}>参照先を選び直してください</option>}
                  {sourceIds.map((id) => <option key={id} value={`raw:${id}`}>元データ · {sources[id].label}</option>)}
                  {earlier.map((previous, i) => <option key={previous.id} value={`step:${previous.id}`}>演算 {i + 1} · {modules[previous.kind].label}</option>)}
                </select></label>}
              </div>
              {step.kind === 'world' && <p className="hint">受信済みの端末姿勢を使用します。時刻が対応しない場合、変換結果は欠損になります。</p>}
            </li>
          );
        })}
      </ol>
      {!value.steps.length && <p className="hint">演算を追加すると、入力信号を加工できます。</p>}
      <button type="button" disabled={value.steps.length >= MAX_STEPS}
        onClick={() => setSteps([...value.steps, { id: newId(), kind: 'gain', params: initialParams('gain') }])}>演算を追加</button>
    </div>
  );
}
