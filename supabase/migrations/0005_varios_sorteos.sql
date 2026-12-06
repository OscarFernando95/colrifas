-- COLRIFAS · varios sorteos con la venta abierta a la vez.
-- Ejecutar después de 0004. Se puede correr más de una vez.
--
-- Hasta ahora un índice impedía tener dos sorteos "abiertos" al mismo tiempo. Se quita: cada sorteo ya tiene
-- sus propios 100 números, reservas, pagos, límites y WhatsApp, así que no se mezclan entre sí.
drop index if exists public.draws_one_open;
