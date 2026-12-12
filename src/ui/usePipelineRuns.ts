import { useEffect, useRef, useState } from 'react';
import type { Recordings } from '../recording/session';
import type { Pipeline, Signal, SignalPoint } from '../pipeline/contracts';
import { PipelineRun } from '../pipeline/runtime';

const EMPTY: Pick<Recordings, 'motion' | 'orientation'> = { motion: [], orientation: [] };
const BATCH = 1024;

interface RunView {
  definition: Pipeline;
  signal?: Signal;
  points: readonly SignalPoint[];
  counts?: PipelineRun['counts'];
  error?: string;
}

interface CachedRun {
  definition: Pipeline;
  data: Pick<Recordings, 'motion' | 'orientation'>;
  run?: PipelineRun;
  error?: string;
}

function buildRun(definition: Pipeline, data: CachedRun['data']): CachedRun {
  try { return { definition, data, run: new PipelineRun(definition, data) }; }
  catch (error) { return { definition, data, error: error instanceof Error ? error.message : String(error) }; }
}

export function usePipelineRuns(
  pipelines: readonly Pipeline[], recordings: Recordings | undefined, start: number, end: number, live: boolean, visible: boolean,
) {
  const { motion, orientation } = recordings ?? EMPTY;
  const count = motion.length;
  const cache = useRef(new Map<string, CachedRun>());
  const [result, setResult] = useState<{ data: CachedRun['data']; views: RunView[]; computing: boolean }>();
  useEffect(() => {
    if (!visible) {
      for (const [id, item] of cache.current) {
        if (item.data.motion !== motion || item.data.orientation !== orientation) cache.current.delete(id);
      }
      setResult(undefined);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const data = { motion, orientation };
    const entries = pipelines.map((definition) => {
      const previous = cache.current.get(definition.id);
      const same = previous?.data.motion === motion && previous.data.orientation === orientation &&
        previous.definition.steps === definition.steps && previous.definition.source === definition.source;
      return same ? { ...previous, definition } : buildRun(definition, data);
    });
    cache.current = new Map(entries.map((item) => [item.definition.id, item]));

    function advance() {
      let computing = false;
      for (const { run } of entries) {
        if (run?.advance(BATCH)) computing = true;
      }
      setResult({
        data,
        views: entries.map(({ definition, run, error }) => ({
          definition, error, signal: run?.signal, counts: run?.counts,
          points: run?.window(start, end, live) ?? [],
        })),
        computing,
      });
      if (computing) timer = setTimeout(advance, 0);
    }
    advance();
    return () => clearTimeout(timer);
  }, [pipelines, motion, orientation, count, start, end, live, visible]);

  if (result?.data.motion !== motion || result.data.orientation !== orientation) return { views: [], computing: false };
  return { computing: result.computing, views: result.views.filter(({ definition }) => pipelines.includes(definition)) };
}
