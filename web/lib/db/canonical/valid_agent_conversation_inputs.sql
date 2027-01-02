CREATE OR REPLACE FUNCTION public.valid_agent_conversation_inputs(request jsonb, manifest jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE STRICT
AS $function$
 SELECT (public.isolation_object(request,
   ARRAY['version','kind','question','scope','references'],
   ARRAY['version','kind','question','scope','references'])
   AND octet_length(request::text)<=65536
   AND request->'version'='1'::jsonb AND request->>'kind' IN ('new','append','retry')
   AND jsonb_typeof(request->'question')='string' AND request->>'question' ~ '[^[:space:]]'
   AND length(request->>'question') BETWEEN 1 AND 4000
   AND jsonb_typeof(request->'scope')='object'
   AND request#>>'{scope,kind}' IN ('completed_attempt','settled_run','general','task','memory','comparison')
   AND jsonb_typeof(request->'references')='array'
   AND public.isolation_object(manifest,ARRAY['version','sources','restrictions'],ARRAY['version','sources','restrictions'])
   AND manifest->'version'='1'::jsonb AND jsonb_typeof(manifest->'sources')='array'
   AND jsonb_typeof(manifest->'restrictions')='array') IS TRUE
$function$;
