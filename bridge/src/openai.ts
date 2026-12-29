import { GrokSession } from './grok.ts';

type Message = Record<string, any>;

// GA Realtime shares the WebSocket transport and PCMU media events. Wait for
// session.updated before sending caller audio or requesting the first turn.
export class OpenAISession extends GrokSession {
  private ready = false;
  private waiting: Message[] = [];
  private timer?: NodeJS.Timeout;

  constructor(label:string) {
    super(label);
    this.once('close', () => { clearTimeout(this.timer); this.waiting = []; });
  }

  override appendAudio(buf:Buffer) {
    if (this.ready) super.appendAudio(buf);
    else if (this.open) this.waiting.push({type:'input_audio_buffer.append',audio:buf.toString('base64')});
  }

  override send(event:Message) {
    if (event.item?.type==='force_message') throw new Error('OpenAI Realtime cannot play verbatim messages.');
    if (event.type!=='session.update') {
      if (this.ready) super.send(event);
      else if (this.open) this.waiting.push(event);
      return;
    }
    const {instructions,tools,audio,voice} = event.session;
    const hint = audio.input.transcription.language_hint?.split('-')[0].toLowerCase();
    if (!this.ready && !this.timer) this.timer = setTimeout(()=>this.close(),10000);
    super.send({type:'session.update',session:{
      type:'realtime',instructions,output_modalities:['audio'],
      tools:tools.map((tool:Message)=>tool.function ? {type:'function',...tool.function} : tool),
      audio:{
        input:{
          format:audio.input.format,
          transcription:{model:'gpt-transcribe',language:/^[a-z]{2}$/.test(hint) ? hint : undefined},
          turn_detection:{type:'server_vad',create_response:!event.session.listenOnly,interrupt_response:!event.session.listenOnly},
        },
        output:{format:audio.output.format,voice:this.ready ? undefined : voice},
      },
    }});
  }

  protected override receive(event:Message) {
    if (event.type==='session.updated' && !this.ready) {
      clearTimeout(this.timer);
      this.ready = true;
      for (const queued of this.waiting) super.send(queued);
      this.waiting = [];
    }
    // Arguments may also finish on a cancelled turn. Only dispatch tools
    // from completed output, once, before the shared response.done handler.
    if (event.type==='response.function_call_arguments.done') return;
    if (event.type==='response.done') {
      if (event.response?.status==='failed') { this.close(); return; }
      if (event.response?.status==='completed') {
        for (const item of event.response.output ?? []) {
          if (item.type==='function_call' && item.call_id && (item.status===undefined || item.status==='completed'))
            super.receive({...item,type:'response.function_call_arguments.done'});
        }
      }
    }
    if (event.type==='error') {
      // Provider messages may echo user data. Cancel can race response.done.
      if (event.error?.code==='response_cancel_not_active') return;
      this.close();
      return;
    }
    super.receive(event);
  }
}
