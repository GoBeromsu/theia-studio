import {expect,it} from 'vitest';
import {pickWorkspaceProject,workspaceProjectUrl} from './projectLink.ts';
it('a saved edit link wins over the last open project in that browser',()=>{const rows=[{id:'original'},{id:'ai-cut'}];expect(pickWorkspaceProject(rows,'?project=ai-cut','original')).toBe('ai-cut');expect(pickWorkspaceProject(rows,'?project=missing','original')).toBe('original');expect(pickWorkspaceProject(rows,'?project=..%2Ftmp','bad')).toBe('original');expect(pickWorkspaceProject([],'?project=original',null)).toBeUndefined();});
it('switching projects updates only the project id and retains local URL context',()=>{expect(workspaceProjectUrl('http://localhost:5173/?view=local&project=original#timeline','ai-cut')).toBe('/?view=local&project=ai-cut#timeline');});
