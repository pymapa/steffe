import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type { Project, SlashSkill } from '@steffe/shared';
import { api } from './api';

export interface ProjectSkills {
  projectName: string;
  skills: SlashSkill[];
  /** Re-read the skill folders (the composer calls it when its `/` menu opens). */
  reload: () => void;
}

/** Skills of the active project, for the composer's `/` menu. */
export const SkillsContext = createContext<ProjectSkills>({ projectName: '', skills: [], reload: () => {} });

export function useSkills(project: Project | null): ProjectSkills {
  const [skills, setSkills] = useState<SlashSkill[]>([]);
  const id = project?.id ?? null;
  const current = useRef(id);
  current.current = id;

  const reload = useCallback(() => {
    if (!id) return;
    api.getSkills(id).then((s) => current.current === id && setSkills(s), () => {});
  }, [id]);

  useEffect(() => {
    setSkills([]);
    reload();
  }, [reload]);

  return { projectName: project?.name ?? '', skills, reload };
}

export function useProjectSkills(): ProjectSkills {
  return useContext(SkillsContext);
}
