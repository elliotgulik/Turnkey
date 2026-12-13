-- Expose per-service per-visit charges (pricing_config.lineCharges:
-- {svc:{base,min}}, GST inclusive) to the public booking page alongside the
-- rates, so a customer's instant estimate uses the same base + qty x rate
-- maths as the CRM quote builder. Still never wages, margins, costs or home
-- address: only the two customer-facing pricing keys are selected.
create or replace function turnkey_private.get_public_business(p_business_id text)
returns jsonb language sql stable security definer set search_path=pg_catalog,public
as $function$
  select jsonb_build_object('name',name,'phone',phone,'email',email,'region',region,
    'logo_url',logo_url,'accent_color',accent_color,'primary_color',primary_color,
    'font_style',font_style,'policies_config',policies_config,
    'rates',pricing_config->'rates',
    'lineCharges',pricing_config->'lineCharges')
  from public.businesses where id=p_business_id;
$function$;
revoke all on function turnkey_private.get_public_business(text) from public, anon, authenticated;
grant execute on function turnkey_private.get_public_business(text) to anon, authenticated, service_role;
