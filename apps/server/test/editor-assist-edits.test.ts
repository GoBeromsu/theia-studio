import { describe, expect, it } from "vitest";
import { durationOf, sequenceCaptions, validateEditorProjectShape, type EditorProject } from "../../../contracts/editor.ts";
import { keepRanges, parseCommand, proposeCommand } from "../src/editor/assist-edits.ts";
import { conservativeKeeps, readCues } from "../src/editor/assist-audio.ts";

const p: EditorProject = {version:1,title:"원본",aspect:"16:9",muted:false,clips:[
  {id:"a", assetId:"same", inMs:12000, outMs:14000}, {id:"b",assetId:"same",inMs:1000,outMs:7000},
],captions:[{id:"caption-2",clipId:"a",startMs:12100,endMs:12300,text:"earlier"},
  {id:"cross",clipId:"b",startMs:1800,endMs:5000,text:"two halves"}, {id:"end",clipId:"b",startMs:6200,endMs:7000,text:"last"}]};

describe("bounded Korean/English edit grammar",()=>{
  it.each([
    ["앞 2초 잘라줘", {op:"head",ms:2000}], ["Trim the first 0.125 seconds", {op:"head",ms:125}], ["마지막 1.5초 삭제해 주세요",{op:"tail",ms:1500}], ["remove last 3s",{op:"tail",ms:3000}],
    ["3초에서 분할",{op:"split",ms:3000}], ["split at 1.5s",{op:"split",ms:1500}], ["현재 위치에서 분할",{op:"split"}], ["split at the playhead",{op:"split"}],
    ['현재 위치에 “안녕하세요” 자막 추가',{op:"caption",text:"안녕하세요"}],['add caption "Keep THIS case!" here',{op:"caption",text:"Keep THIS case!"}],
  ])("parses %s",(text,out)=>expect(parseCommand(String(text))).toEqual(out));
  it.each(["split at -3s", "trim first one hundred seconds and delete everything", "do not split at 3s", "trim first 1s; exit",'add caption "one" here and "two"'])
    ("does not guess or execute %s",text=>expect(()=>parseCommand(text)).toThrow());
  it("maps the sequence playhead to the second instance's source, bifurcates a crossing caption, and is deterministic",()=>{
    const before=structuredClone(p), out=proposeCommand(p,"split here",4000).project;
    expect(out.clips.map(c=>[c.assetId,c.inMs,c.outMs])).toEqual([["same",12000,14000],["same",1000,3000],["same",3000,7000]]);
    const cues=sequenceCaptions(out).filter(c=>c.text==="two halves");
    expect(cues.map(c=>[c.clipId,c.startMs,c.endMs,c.seqStartMs,c.seqEndMs])).toEqual([["b",1800,3000,2800,4000],[out.clips[2]!.id,3000,5000,4000,6000]]);
    expect(cues[0]?.id).toBe("cross"); expect(cues[1]?.id).not.toBe("cross"); expect(validateEditorProjectShape(out)).toBe(true);
    expect(durationOf(out)).toBe(durationOf(p)); expect(proposeCommand(p,"4초에서 분할").project).toEqual(out); expect(p).toEqual(before);
  });
  it("trims across the sequence head and a selected clip's tail without shifting source timestamps",()=>{
    const head=proposeCommand(p,"trim first 3 seconds").project;
    expect(head.clips.map(c=>[c.id,c.inMs,c.outMs])).toEqual([["b",2000,7000]]);
    expect(sequenceCaptions(head).map(c=>[c.id,c.startMs,c.seqStartMs,c.seqEndMs])).toEqual([["cross",2000,0,3000],["end",6200,4200,5000]]);
    const tail=proposeCommand(p,"마지막 1.5초 삭제",0,"b").project;
    expect(tail.clips[0]).toEqual(p.clips[0]); expect(tail.clips[1]?.outMs).toBe(5500); expect(tail.captions.map(c=>c.id)).toEqual(["caption-2","cross"]);
  });
  it("adds bounded, literal caption text on the right side of a sequence boundary",()=>{
    const out=proposeCommand(p,'add caption "$(ordinary caption text)" here',2000,"b").project;
    expect(()=>proposeCommand(p,'add caption "selected" here',2000,"a")).toThrow(/선택한 클립 밖/);
    expect(out.captions.at(-1)).toMatchObject({clipId:"b",startMs:1000,endMs:3000,text:"$(ordinary caption text)"});
    expect(proposeCommand(p,'자막 "끝" 추가',7900).project.captions.at(-1)?.endMs).toBe(7000);
  });
  it("rejects an entire-timeline removal, missing playhead, boundary split, or split after end",()=>{
    for(const [text,at] of [["trim last 8s",0],["split here",undefined],["split here",2000],["split at 20s",0]] as const) expect(()=>proposeCommand(p,text,at)).toThrow();
  });
  it("preserves a surviving caption's ID even if its original clip's first fragment lies elsewhere",()=>{
    const cut=keepRanges(p,new Map([["b",[[1000,1200],[6000,6900]]]]));
    expect(cut.captions.find(c=>c.id==="end")).toMatchObject({clipId:cut.clips.at(-1)?.id,startMs:6200,endMs:6900});
    expect(cut.captions.some(c=>c.id==="cross")).toBe(false);
  });
});

describe("local audio records",()=>{
  it("skips whole-clip silence and never removes breaths adjacent to a detected pause",()=>{
    expect(conservativeKeeps(p.clips[1]!,[[0,6000]])).toEqual([[1000,7000]]);
    expect(conservativeKeeps(p.clips[1]!,[[2000,4000]])).toEqual([[1000,3180],[4820,7000]]);
  });
  it("does not propose punctuation-only Whisper output as speech in ambience",()=>{
    expect(readCues({segments:[{start:0,end:1,text:" .",words:[{start:0,end:1,word:" ."}]}]},"mlx-whisper",6000)).toEqual([]);
  });
  it("maps genuine whisper.cpp offset fields, clamps the last cue, and discards untimed or blank audio markers",()=>{
    expect(readCues({transcription:[{offsets:{from:320,to:7000},text:" words"},{offsets:{from:0,to:1},text:"[BLANK_AUDIO]"},{text:"no fabricated timing"}]},"whisper-cli",2000)).toEqual([{startMs:320,endMs:2000,text:"words"}]);
  });
});
