import { researchObjectives, type MissionDraft } from './contracts.js';
import type { InstrumentDraft, InstrumentDraftController } from './use-instrument-draft.js';

export function InstrumentResearch({
  draft,
  existing,
  controller,
}: {
  draft: InstrumentDraft;
  existing: MissionDraft | undefined;
  controller: InstrumentDraftController;
}) {
  const { name, scope, research } = draft;
  const { instrument, objective, constraints } = research;
  return (
    <form
      className="card research-draft"
      onSubmit={(event) => {
        event.preventDefault();
        controller.save();
      }}
    >
      <div className="terminal-heading">
        <h2>Research {instrument}</h2>
        <button
          type="button"
          className="secondary"
          onClick={() => {
            controller.leave(() => undefined);
          }}
        >
          Close
        </button>
      </div>
      <p>
        Local sandbox mission draft.{' '}
        {existing && existing.research?.instrument !== instrument
          ? 'Saving replaces the currently stored mission draft.'
          : 'Research has not started.'}
      </p>
      <div className="form-grid">
        <label>
          Mission name
          <input
            value={name}
            maxLength={100}
            onChange={(e) => {
              controller.update({ ...draft, name: e.target.value });
            }}
            required
          />
        </label>
        <label>
          Research objective
          <select
            value={objective}
            onChange={(e) => {
              const option = researchObjectives.safeParse(e.target.value);
              if (option.success)
                controller.update({ ...draft, research: { ...research, objective: option.data } });
            }}
          >
            {researchObjectives.options.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </label>
        <label className="wide">
          Research instructions
          <textarea
            value={scope}
            maxLength={2000}
            onChange={(e) => {
              controller.update({ ...draft, scope: e.target.value });
            }}
            required
          />
        </label>
        <label className="wide">
          Research constraints
          <textarea
            value={constraints}
            maxLength={1500}
            onChange={(e) => {
              controller.update({
                ...draft,
                research: { ...research, constraints: e.target.value },
              });
            }}
          />
        </label>
      </div>
      <button type="submit" disabled={controller.pending}>
        Save research draft
      </button>
      {!controller.pending && controller.status && <p role="status">{controller.status}</p>}
    </form>
  );
}
