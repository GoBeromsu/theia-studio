// @vitest-environment jsdom
import './ui/test-dom.ts';
import {render,screen,fireEvent} from '@testing-library/react';
import {expect,it,vi} from 'vitest';
import { CaptionReview } from './CaptionReview.tsx';
import { UIProvider } from './ui/index.ts';
import {resolveKeymap} from './keymap.ts';
it('keeps evidence separate from approval and skip',()=>{
 const patch={id:'id',before:'원문',after:'수정',enBefore:'before',enAfter:'after'},onAccept=vi.fn(),onSkip=vi.fn();
 render(<UIProvider keymap={resolveKeymap()}><CaptionReview preview={{highConfidence:[],review:[{patch,evidence:[{id:'prev',text:'앞 발화'}],reason:'재확인'}]}} onAccept={onAccept} onSkip={onSkip}/></UIProvider>);expect(screen.getByText('원문')).toBeTruthy();expect(screen.getByText('after')).toBeTruthy();expect(onAccept).not.toHaveBeenCalled();fireEvent.click(screen.getByRole('button',{name:'적용'}));expect(onAccept).toHaveBeenCalledWith(patch);fireEvent.click(screen.getByRole('button',{name:'건너뛰기'}));expect(onSkip).toHaveBeenCalledWith('id');
});
