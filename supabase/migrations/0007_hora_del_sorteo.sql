-- COLRIFAS · hora del sorteo, para la cuenta regresiva de la web.
-- Ejecutar después de 0006. Se puede correr más de una vez.
--
-- Hasta ahora un sorteo solo tenía fecha. Se agrega la hora (opcional): hora local de Colombia, que no tiene horario de
-- verano, así que no hay zonas horarias que cuidar. Los sorteos que ya existen quedan sin hora (null) y la web no les
-- muestra cuenta regresiva hasta que el equipo se la ponga desde "Editar sorteo".
alter table public.draws add column if not exists draw_time time;
comment on column public.draws.draw_time is 'Hora del sorteo en Colombia (UTC-5). null = sin hora, la web no muestra cuenta regresiva.';

-- Avisa a la API de Supabase que el esquema cambió, para que la columna nueva se vea de inmediato.
notify pgrst, 'reload schema';
