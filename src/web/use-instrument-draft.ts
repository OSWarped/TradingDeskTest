import { useEffect, useState } from 'react';
import { missionDraft, type MissionDraft } from './contracts.js';

export type InstrumentDraft = MissionDraft & { research: NonNullable<MissionDraft['research']> };

export function useInstrumentDraft(
  existing: MissionDraft | undefined,
  persist: (draft: MissionDraft) => boolean,
) {
  const [editor, setEditor] = useState<{ draft: InstrumentDraft; original: InstrumentDraft }>();
  const [pending, setPending] = useState<() => void>();
  const [status, setStatus] = useState('');
  const dirty = !!editor && JSON.stringify(editor.draft) !== JSON.stringify(editor.original);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => {
      window.removeEventListener('beforeunload', warn);
    };
  }, [dirty]);

  const finish = (action: () => void) => {
    setEditor(undefined);
    setPending(undefined);
    setStatus('');
    action();
  };
  const leave = (action: () => void) => {
    if (dirty) {
      setPending(() => action);
      return;
    }
    finish(action);
  };
  const open = (instrument: string) => {
    if (editor?.draft.research.instrument === instrument) return;
    leave(() => {
      const draft: InstrumentDraft =
        existing?.research?.instrument === instrument
          ? { ...existing, research: existing.research }
          : {
              name: 'Research ' + instrument,
              scope: '',
              research: {
                instrument,
                objective: 'Evaluate investment opportunity',
                constraints: '',
              },
            };
      setEditor({ draft, original: draft });
    });
  };
  const save = () => {
    if (!editor) return;
    const candidate = missionDraft.safeParse(editor.draft);
    if (!candidate.success || !candidate.data.research) {
      setStatus('Enter a mission name and at least 10 characters of research instructions.');
      return;
    }
    if (
      existing &&
      existing.research?.instrument !== candidate.data.research.instrument &&
      !window.confirm('Replace the previously saved sandbox mission with this draft?')
    ) {
      setStatus('Saved mission was kept. Your edited draft is still unsaved.');
      return;
    }
    if (!persist(candidate.data)) {
      setStatus('Draft is unsaved. Retry when browser storage is available.');
      return;
    }
    if (pending) {
      finish(pending);
      return;
    }
    const saved = { ...candidate.data, research: candidate.data.research };
    setEditor({ draft: saved, original: saved });
    setStatus('Sandbox mission draft saved. Research has not started.');
  };
  return {
    draft: editor?.draft,
    dirty,
    status,
    pending: !!pending,
    open,
    leave,
    save,
    update: (draft: InstrumentDraft) => {
      setEditor((current) => (current ? { ...current, draft } : current));
      setStatus('');
    },
    discard: () => {
      if (pending) finish(pending);
    },
    cancel: () => {
      setPending(undefined);
    },
  };
}

export type InstrumentDraftController = ReturnType<typeof useInstrumentDraft>;
