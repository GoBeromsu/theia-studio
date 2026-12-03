#!/usr/bin/env node
/** Offline only. Never POST/PUT a project or overwrite an existing output. Input may be a GET
 * envelope or a plain EditorProject. `apply` writes a create payload without a saved project ID. */
import {readFile,writeFile} from 'node:fs/promises';
import {validateEditorProjectShape} from '../contracts/editor.ts';
import {applyCaptionWordMap,buildCaptionWordMap} from '../apps/server/src/editor/caption-alignment.ts';
import {readCues} from '../apps/server/src/editor/assist-audio.ts';
const [mode,projectPath,inputPath,outputPath,assetId,engineLabel]=process.argv.slice(2);
if(!projectPath||!inputPath||!outputPath||!['build','apply'].includes(mode??'')||(mode==='build'&&!assetId))throw Error('node scripts/align-caption-words.ts build PROJECT.json MLX.json OUT.json ASSET_ID [ENGINE] | apply PROJECT.json MAP.json NEW.json');
const load=async(p:string)=>JSON.parse(await readFile(p,'utf8'));
const data=await load(projectPath), project=data.project??data, input=await load(inputPath);
if(!validateEditorProjectShape(project))throw Error('Invalid input project');
const result=mode==='build'?buildCaptionWordMap(project,assetId!,readCues(input,Array.isArray(input.segments)?'mlx-whisper':'whisper-cli',86_400_000).flatMap(c=>c.words??[]),engineLabel??'local-asr'):{project:applyCaptionWordMap(project,input)};
if('project' in result&&!validateEditorProjectShape(result.project))throw Error('Invalid aligned copy');
await writeFile(outputPath,JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
console.log(`${mode}: ${'project' in result?result.project.captions.filter(c=>c.words?.length).length:Object.values(result.byCaptionId).filter(r=>r.words.length).length} cues with source evidence; ${outputPath}`);
