-- Duet quote review floor: 40% target margin (with leeway in code), down from 55%.
-- The 55% default made nearly every quote at Nova's actual prices look "below minimum".
alter table public.ai_global_controls alter column target_margin set default 0.40;
update public.ai_global_controls set target_margin = 0.40 where target_margin = 0.55;
