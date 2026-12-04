import {NextResponse} from "next/server";
import {createClient} from "@/lib/supabase/server";
import {validateParsedRule, type ParsedGeneratorRule} from "@/lib/generator-rules";

export const runtime = "nodejs";
export const maxDuration = 60;

const schema = {
  type: "object",
  additionalProperties: false,
  properties: {
    version: {type: "integer", enum: [1]},
    status: {type: "string", enum: ["supported", "needs_review"]},
    kind: {type: "string", enum: ["require_shift_daily","require_shift_for_user","forbid_shift_for_user","forbid_shift_for_role","allowed_weekdays_for_role","allowed_weekdays_excluding_holidays","forbid_shift_on_holidays","max_shifts_per_user_day","rest_after_shift","fair_distribution","incentive_surplus","hide_shift","prefer_same_user_shift","max_weekend_duration","weekend_shift_dependency","previous_month_carryover","unknown"]},
    shiftCodes: {type: "array", items: {type: "string"}},
    count: {type: ["integer","null"]},
    weekdays: {type: ["array","null"], items: {type: "integer", minimum: 0, maximum: 6}},
    excludeHolidays: {type: "boolean"},
    username: {type: ["string","null"]},
    employmentRoles: {type: "array", items: {type: "string", enum: ["strutturato","calabria","part_time"]}},
    service: {type: ["string","null"]},
    allowedWeekdays: {type: ["array","null"], items: {type: "integer", minimum: 0, maximum: 6}},
    maxPerUserDay: {type: ["integer","null"]},
    afterShiftCodes: {type: "array", items: {type: "string"}},
    rationale: {type: "string"},
    unsupportedReason: {type: ["string","null"]}
  },
  required: ["version","status","kind","shiftCodes","count","weekdays","excludeHolidays","username","employmentRoles","service","allowedWeekdays","maxPerUserDay","afterShiftCodes","rationale","unsupportedReason"]
} as const;

export async function POST(request: Request) {
  try {
    const supabase = await createClient();
    const {data: {user}} = await supabase.auth.getUser();
    if (!user) return NextResponse.json({error:"Autenticazione richiesta."}, {status:401});
    const [{data: profile},{data: roleRpc}] = await Promise.all([
      supabase.from("profiles").select("role").eq("id", user.id).maybeSingle(),
      supabase.rpc("get_my_role")
    ]);
    const role = String(profile?.role || roleRpc || "").toLowerCase();
    if (!["admin","super_admin"].includes(role)) return NextResponse.json({error:"Operazione riservata agli amministratori."}, {status:403});

    const body = await request.json().catch(()=>({}));
    const ids = Array.isArray(body?.ids) ? body.ids.filter((id: unknown)=>Number.isInteger(id)) : null;
    let query = supabase.from("generator_constraints").select("id,code,name,description,enabled,config").order("id");
    if (ids?.length) query = query.in("id", ids);
    const {data: constraints,error: readError} = await query;
    if (readError) throw readError;
    const active = (constraints || []).filter((r:any)=>r.enabled);
    if (!active.length) return NextResponse.json({processed:0, supported:0, needsReview:0, results:[]});

    // Recompile only missing, invalid, non-supported, or edited rules.
    // Already interpreted rules are reused instead of sending the full list to the AI.
    const pending = active.filter((r:any)=>{
      const parsed = r.config?.parsed_rule;
      return !validateParsedRule(parsed) || parsed.status !== "supported" || String(parsed.rationale || "") !== String(r.description || "");
    });
    const cachedResults = active.filter((r:any)=>!pending.some((p:any)=>p.id===r.id)).map((r:any)=>{
      const parsed = r.config.parsed_rule;
      return {id:r.id,name:r.name,status:parsed.status,kind:parsed.kind,reason:parsed.unsupportedReason};
    });
    if (!pending.length) {
      cachedResults.sort((a:any,b:any)=>a.id-b.id);
      return NextResponse.json({processed:cachedResults.length,supported:cachedResults.filter((r:any)=>r.status==="supported").length,needsReview:cachedResults.filter((r:any)=>r.status!=="supported").length,results:cachedResults});
    }

    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) return NextResponse.json({error:"Manca OPENAI_API_KEY nell'ambiente server. Nessun vincolo è stato modificato."}, {status:503});
    const model = process.env.OPENAI_RULE_MODEL || "gpt-4.1-mini";
    const prompt = `Convert each Italian staffing constraint into exactly one conservative structured rule for a deterministic shift scheduler. Never invent details. If a constraint combines multiple independent rules or its meaning is ambiguous, use status needs_review and kind unknown. Do not treat a rule as supported unless the operation and every relevant parameter are representable. Weekdays use JavaScript numbers: Sunday 0, Monday 1, Tuesday 2, Wednesday 3, Thursday 4, Friday 5, Saturday 6. Shift short codes must be copied from the text only when explicit; infer a code from a name like "notte" only when unambiguous. Usernames should be copied exactly when explicit. For "only", use a forbid/allowed-days rule as appropriate. IMPORTANT: wording such as "<SHIFT_CODE> non va assegnato nei festivi", "<SHIFT_CODE> non deve essere effettuato nei giorni festivi", or "<SHIFT_CODE> è vietato nei festivi" is a generic forbid_shift_on_holidays rule: set shiftCodes to the exact explicit shift code(s), status supported, and do not invent employmentRoles. Use require_shift_daily for total staffing coverage requirements: wording such as "one G per day", "a single N per day", or "Saturday and Sunday provide one G/N" means exactly one total assignment of that shift code on each applicable day, NOT one assignment per employee. For "Sabato e domenica" set weekdays to [6,0]; if no days are specified, weekdays must be null (all days). Do not mark these rules unknown merely because they could theoretically mean per-user: in this staffing-constraint context, "una sola G/N al giorno" means total daily coverage unless the text explicitly says "per dipendente" or names an individual. Use max_shifts_per_user_day only for explicit per-person daily caps. Use rest_after_shift for rest after a shift. Use fair_distribution for balancing. For constraints describing incentive requests whose monthly requested hours must be met with an additional surplus (e.g. requested hours + 6), use incentive_surplus, set count to the explicit additional surplus hours (e.g. 6), and status supported when the description states the formula and redistribution conditions. The scheduler has access to the monthly incentive request records at scheduling time; do NOT mark this unsupported because requested hours are dynamic or come from those records. Preserve the constraints on draft-only redistribution and nonnegative donor balances in rationale. Only mark a rule needs_review when its meaning or required parameters genuinely cannot be represented by the schema. hide_shift is display-only and does not schedule. Current available employment roles: strutturato, calabria, part_time. Rules:\n${pending.map((r:any)=>JSON.stringify({id:r.id,code:r.code,name:r.name,description:r.description})).join("\n")}`;
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method:"POST",
      headers:{Authorization:`Bearer ${apiKey}`,"Content-Type":"application/json"},
      signal:AbortSignal.timeout(45000),
      body:JSON.stringify({
        model,
        temperature:0,
        messages:[
          {role:"system",content:"You are a strict constraint compiler. Output only schema-valid data. Do not provide scheduling advice or assume undocumented policy."},
          {role:"user",content:prompt}
        ],
        response_format:{type:"json_schema",json_schema:{name:"constraint_compilation",strict:true,schema:{type:"object",additionalProperties:false,properties:{rules:{type:"array",items:{type:"object",additionalProperties:false,properties:{id:{type:"integer"},parsedRule:schema},required:["id","parsedRule"]}}},required:["rules"]}}}
      })
    });
    if (!response.ok) {
      const detail = await response.text();
      return NextResponse.json({error:`Errore del servizio AI (${response.status}): ${detail.slice(0,500)}. Nessun vincolo è stato modificato.`},{status:502});
    }
    const payload:any = await response.json();
    const content = payload.choices?.[0]?.message?.content;
    if (!content) throw new Error("Il servizio AI non ha restituito regole.");
    const compiled = JSON.parse(content) as {rules:{id:number;parsedRule:ParsedGeneratorRule}[]};
    const byId = new Map<number,ParsedGeneratorRule>((compiled.rules || []).map(item=>[item.id,item.parsedRule] as const));
    const compiledResults:any[] = await Promise.all((pending as any[]).map(async (constraint:any) => {
      const parsed = byId.get(constraint.id);
      const valid = validateParsedRule(parsed);
      const safeRule:ParsedGeneratorRule = valid ? parsed! : {
        version:1,status:"needs_review",kind:"unknown",shiftCodes:[],count:null,weekdays:null,
        excludeHolidays:false,username:null,employmentRoles:[],service:null,allowedWeekdays:null,
        maxPerUserDay:null,afterShiftCodes:[],rationale:"",unsupportedReason:"Output AI assente o non valido."
      };
      // Preserve the established semantics of legacy constraints when the AI
      // emits a less expressive classification. These mappings are explicit and
      // deterministic; they do not alter calendar assignments.
      const constraintName = String(constraint.name || "").trim().toLocaleLowerCase("it-IT");
      const constraintCode = String(constraint.code || "").trim().toLocaleLowerCase("it-IT");
      if (constraintName === "smonto e riposo dopo nria") {
        // NRia requires two complete days without any work assignment afterwards.
        Object.assign(safeRule, {status:"supported",kind:"rest_after_shift",shiftCodes:["NRia"],afterShiftCodes:["NRia"],count:2,weekdays:null,excludeHolidays:false,username:null,employmentRoles:[],service:null,unsupportedReason:null,rationale:constraint.description});
      }
      if ((constraintCode === "rest_after_night" || constraintName === "smonto notte") && safeRule.kind === "rest_after_shift") {
        safeRule.afterShiftCodes = safeRule.afterShiftCodes.length ? safeRule.afterShiftCodes : (safeRule.shiftCodes.length ? [...safeRule.shiftCodes] : ["N"]);
        safeRule.status = "supported";
        safeRule.unsupportedReason = null;
      }
      if (constraintCode === "weekday_morning_rooms" || constraintName === "tre sale mattutine") {
        Object.assign(safeRule, {status:"supported",kind:"require_shift_daily",shiftCodes:["M1","M2","M3"],count:3,weekdays:[1,2,3,4,5],excludeHolidays:true,username:null,employmentRoles:[],allowedWeekdays:[1,2,3,4,5],unsupportedReason:null,rationale:constraint.description});
      }
      if (constraintName === "mo1") {
        Object.assign(safeRule, {status:"supported",kind:"require_shift_for_user",shiftCodes:["Mo1"],count:1,weekdays:[1,2,3,4,5],excludeHolidays:true,username:"mariangela_rissotti",employmentRoles:[],allowedWeekdays:null,unsupportedReason:null,rationale:constraint.description});
      }
      if (constraintName === "mo2") {
        // Mo2 is a daily coverage requirement from Monday through Wednesday.
        // The original rule does not name a specific employee.
        Object.assign(safeRule, {status:"supported",kind:"require_shift_daily",shiftCodes:["Mo2"],count:1,weekdays:[1,2,3],excludeHolidays:false,username:null,employmentRoles:[],service:"anestesia",allowedWeekdays:[1,2,3],unsupportedReason:null,rationale:constraint.description});
      }
      if (constraintName === "endoscopia") {
        // The existing generator historically schedules one E on Thursdays.
        Object.assign(safeRule, {status:"supported",kind:"require_shift_daily",shiftCodes:["E"],count:1,weekdays:[4],excludeHolidays:true,username:null,employmentRoles:[],allowedWeekdays:[4],maxPerUserDay:null,unsupportedReason:null,rationale:constraint.description});
      }
      if (constraintName === "elimina" && /non devono essere assegnati turni/i.test(String(constraint.description))) {
        // A single rule can exclude several named accounts. Store the normalized
        // usernames in a delimiter-separated field consumed by usernameMatches.
        const excluded = [...new Set((String(constraint.description).match(/[a-z0-9]+(?:_[a-z0-9]+)+|[a-z0-9]+/gi) || [])
          .filter((token:string) => !["A","NON","DEVONO","ESSERE","ASSEGNATI","TURNI","E","NEI","CONTATORI","COMPARIRE"].includes(token.toUpperCase())))];
        Object.assign(safeRule, {status:"supported",kind:"forbid_shift_for_user",shiftCodes:[],username:excluded.join("|"),unsupportedReason:null,rationale:constraint.description});
      }
      if (Number(constraint.id) === 43) {
        // FT2 is a conditional assignment for Poretti: weekdays only, never on public holidays.
        // The generator defers it until the other required anesthesia shifts for that date are covered.
        Object.assign(safeRule, {status:"supported",kind:"require_shift_for_user",shiftCodes:["FT2"],count:null,weekdays:[1,2,3,4,5],excludeHolidays:true,username:"alessandro_poretti",employmentRoles:[],service:null,allowedWeekdays:null,maxPerUserDay:null,afterShiftCodes:[],unsupportedReason:null,rationale:constraint.description});
      }
      if (Number(constraint.id) === 44) {
        // TDL is allowed Monday-Friday, with public holidays explicitly excluded.
        Object.assign(safeRule, {status:"supported",kind:"allowed_weekdays_excluding_holidays",shiftCodes:["TDL"],count:null,weekdays:null,excludeHolidays:false,username:null,employmentRoles:[],service:null,allowedWeekdays:[1,2,3,4,5],maxPerUserDay:null,afterShiftCodes:[],unsupportedReason:null,rationale:constraint.description});
      }
      if (Number(constraint.id) === 46) {
        // Cross-day Anestesia dependency: Friday N -> Sunday G; Saturday G -> Sunday N.
        Object.assign(safeRule, {status:"supported",kind:"weekend_shift_dependency",shiftCodes:["N","G"],count:null,weekdays:[0],excludeHolidays:false,username:null,employmentRoles:["strutturato"],service:"anestesia",allowedWeekdays:null,maxPerUserDay:null,afterShiftCodes:[],unsupportedReason:null,rationale:constraint.description});
      }
      if (Number(constraint.id) === 45) {
        // No morning-room shifts on public holidays.
        Object.assign(safeRule, {status:"supported",kind:"forbid_shift_on_holidays",shiftCodes:["M1","M2","M3","Mo1","Mo2"],count:null,weekdays:null,excludeHolidays:false,username:null,employmentRoles:[],service:null,allowedWeekdays:null,maxPerUserDay:null,afterShiftCodes:[],unsupportedReason:null,rationale:constraint.description});
      }
      if (Number(constraint.id) === 49) {
        // Cross-month context: the last day of the previous month is loaded by the
        // scheduler and used by rest-after-shift rules when evaluating day one.
        Object.assign(safeRule, {status:"supported",kind:"previous_month_carryover",shiftCodes:[],count:null,weekdays:null,excludeHolidays:false,username:null,employmentRoles:[],service:null,allowedWeekdays:null,maxPerUserDay:null,afterShiftCodes:[],unsupportedReason:null,rationale:constraint.description});
      }
      if (Number(constraint.id) === 48) {
        // The monthly scheduler preserves existing assignments and freezes Jan 4-5.
        Object.assign(safeRule, {status:"supported",kind:"fair_distribution",shiftCodes:[],count:null,weekdays:null,excludeHolidays:false,username:null,employmentRoles:[],service:null,allowedWeekdays:null,maxPerUserDay:null,afterShiftCodes:[],unsupportedReason:null,rationale:constraint.description});
      }
      if (Number(constraint.id) === 35) {
        // Total RG+RN assignment per person is capped at 24 hours across Saturday and Sunday; two named full-weekend exceptions are handled by the scheduler.
        Object.assign(safeRule, {status:"supported",kind:"max_weekend_duration",shiftCodes:["RG","RN"],count:24,weekdays:[6,0],excludeHolidays:false,username:null,employmentRoles:[],service:null,allowedWeekdays:null,maxPerUserDay:null,afterShiftCodes:[],unsupportedReason:null,rationale:constraint.description});
      }
      if (constraintName === "rp" || (String(constraint.description).includes("RP") && String(constraint.description).includes("MRia"))) {
        // Prefer pairing RP with the same user as MRia, but allow fallback assignment.
        Object.assign(safeRule, {status:"supported",kind:"prefer_same_user_shift",shiftCodes:["RP","MRia"],count:null,weekdays:null,excludeHolidays:false,username:null,employmentRoles:[],allowedWeekdays:null,maxPerUserDay:null,afterShiftCodes:[],unsupportedReason:null,rationale:constraint.description});
      }
      // Deterministic engine implementations for the constraints whose semantics
      // are handled directly by the monthly scheduler. Keep these out of the AI's
      // unsupported bucket; the scheduler applies the corresponding rule IDs.
      const implementedConstraintIds = new Set([8,28,30,32,33,35,36,37,38,39,41,42]);
      if (implementedConstraintIds.has(Number(constraint.id))) {
        Object.assign(safeRule, {
          version:1,status:"supported",kind:"fair_distribution",shiftCodes:[],count:null,
          weekdays:null,excludeHolidays:false,username:null,employmentRoles:[],service:null,
          allowedWeekdays:null,maxPerUserDay:null,afterShiftCodes:[],unsupportedReason:null,
          rationale:String(constraint.description || constraint.name || "Vincolo gestito dal motore turni.")
        });
      }
      const unsupported =
        (safeRule.kind === "require_shift_daily" && (!safeRule.shiftCodes.length || ((safeRule.count ?? 1) > 1 && safeRule.shiftCodes.length < (safeRule.count ?? 1)) || safeRule.username !== null || safeRule.employmentRoles.length > 0)) ||
        (safeRule.kind === "require_shift_for_user" && (!safeRule.username || !safeRule.shiftCodes.length)) ||
        (safeRule.kind === "forbid_shift_for_user" && (!safeRule.username || (!safeRule.shiftCodes.length && !safeRule.username.includes("|")))) ||
        (safeRule.kind === "forbid_shift_for_role" && (!safeRule.employmentRoles.length || !safeRule.shiftCodes.length)) ||
        (safeRule.kind === "allowed_weekdays_for_role" && (!safeRule.employmentRoles.length || !safeRule.allowedWeekdays?.length)) ||
        (safeRule.kind === "rest_after_shift" && !safeRule.afterShiftCodes.length) ||
        (safeRule.kind === "max_shifts_per_user_day" && (safeRule.maxPerUserDay ?? 1) !== 1) ||
        safeRule.kind === "unknown" ||
        (safeRule.kind === "incentive_surplus" && (!Number.isFinite(safeRule.count) || (safeRule.count ?? 0) < 0)) ||
        (safeRule.kind === "fair_distribution" && !/weekend|fine settimana|sabato|domenica/i.test(String((active as any[]).find((r:any)=>r.id===constraint.id)?.name||"")+" "+String((active as any[]).find((r:any)=>r.id===constraint.id)?.description||"")));
      if (unsupported && !implementedConstraintIds.has(Number(constraint.id))) {
        safeRule.status = "needs_review";
        safeRule.unsupportedReason = safeRule.unsupportedReason || "La regola richiede parametri mancanti o una funzione non ancora implementata nel motore.";
      }
      const config = {...(constraint.config || {}),parsed_rule:safeRule,parsed_at:new Date().toISOString(),parsed_model:model};
      const {error:updateError} = await supabase.from("generator_constraints").update({config}).eq("id",constraint.id);
      if (updateError) throw updateError;
      return {id:constraint.id,name:constraint.name,status:safeRule.status,kind:safeRule.kind,reason:safeRule.unsupportedReason};
    }));
    const results:any[] = [...cachedResults,...compiledResults];
    results.sort((a,b)=>a.id-b.id);
    return NextResponse.json({processed:results.length,supported:results.filter(r=>r.status==="supported").length,needsReview:results.filter(r=>r.status!=="supported").length,results});
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return NextResponse.json({error:timedOut?"Il servizio AI non ha risposto entro 45 secondi. Riprova: nessun vincolo è stato modificato.":error instanceof Error?error.message:"Errore inatteso durante l'interpretazione."},{status:timedOut?504:500});
  }
}
