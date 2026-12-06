type Rpc=(name:string,args:Record<string,unknown>)=>Promise<any>;
const root=(Deno.env.get('OPENAI_API_BASE')||'https://api.openai.com/v1')+'/live/sessions';
type VoiceSettings = {instructions: string; input: unknown[]; voice: string};

function headers() {
  const key=Deno.env.get('OPENAI_API_KEY');
  if(!key) throw new Error('voice_unavailable');
  return {Authorization:`Bearer ${key}`,'Content-Type':'application/json'};
}

async function hangUp(providerId:string) {
  if (!/^live_[A-Za-z0-9_-]{4,120}$/.test(providerId)) return false;
  try {
    const result=await fetch(`${root}/${encodeURIComponent(providerId)}/hangup`,{method:'POST',headers:headers(),signal:AbortSignal.timeout(5000)});
    return result.ok||result.status===404||result.status===410;
  } catch {return false;}
}

export async function startVoice(rpc:Rpc,user:string,product:string|null,sdp:string,level:string,language:string,settings?:VoiceSettings) {
  if(!sdp.startsWith('v=0')||sdp.length>28000) throw new Error('invalid_sdp');
  const ticket=await rpc('evo_course_launch_voice_reserve',{p_user:user,p_product:product});
  let providerId='';
  try {
    const response=await fetch(root,{method:'POST',headers:headers(),signal:AbortSignal.timeout(18000),
      body:JSON.stringify({session:{model:'gpt-live-1',
        instructions:settings?.instructions ?? `Coach an English learner at level ${level}. Begin with a brief friendly question, speak at the learner's pace, let the learner answer, and offer a short correction. Give explanations in ${language} on request. Use simple language and a slower pace at A1 and A2.`,
        ...(settings?.input.length ? {input:settings.input} : {}),
        audio:{output:{voice:settings?.voice ?? 'marin'}}},transport:{type:'webrtc',sdp}})});
    const data=await response.json().catch(()=>null);
    providerId=data?.session?.id||'';
    if(!response.ok||typeof data?.transport?.sdp!=='string'||!providerId)throw new Error('voice_unavailable');
    const attached=await rpc('evo_course_launch_voice_attach',{p_user:user,p_id:ticket.id,p_provider:providerId});
    return {ok:true,id:ticket.id,deadline:attached.deadline,server_now:attached.server_now,sdp:data.transport.sdp};
  } catch {
    if(providerId)await hangUp(providerId);
    await rpc('evo_course_launch_voice_end',{p_id:ticket.id});
    throw new Error('voice_unavailable');
  }
}

export async function endVoice(rpc:Rpc,user:string,id:string) {
  const ticket=await rpc('evo_course_launch_voice_get',{p_user:user,p_id:id});
  if(ticket?.provider_id&&!await hangUp(ticket.provider_id))throw new Error('voice_end_pending');
  if(ticket)await rpc('evo_course_launch_voice_end',{p_id:ticket.id});
  return {ok:true};
}

export async function endExpired(rpc:Rpc,key:string) {
  const tickets=await rpc('evo_course_launch_voice_due',{p_key:key});
  await Promise.all(tickets.map(async (ticket:{id:string;provider_id:string})=>{
    if(await hangUp(ticket.provider_id))await rpc('evo_course_launch_voice_end',{p_id:ticket.id});
  }));
  return {ok:true};
}
