# Tienda de refugios (Telegram Stars)

La versión visible de Dinomundo permite elegir gratis Casa, Cabaña, Cueva o Tienda, personalizar el exterior y descubrir adornos gratuitos. No cobra si el servicio de tienda no está activo.

## Integración del Worker
- Incluir `shelter-stars.js` como parte de `worker.js`. En el manejador `fetch`, tras crear la URL, consultar `const shop=await shelterShopRoute(r,e,u);if(shop)return shop;`.
- En el webhook existente, después de comprobar el secreto y analizar el JSON, consultar `const paid=await shelterStarsWebhook(payload,e,r);if(paid)return paid;` antes del procesamiento original.
- Mantener `SHELTER_STARS_ENABLED=false`, las vinculaciones existentes, el secreto del webhook y los mensajes pendientes. Antes de activar, verificar el canal de soporte del vendedor y añadir `pre_checkout_query` a los tipos que ya recibe el webhook. Los pagos confirmados y reembolsos llegan dentro de `message`. No usar el bot de ventas como destino de su propio `/paysupport`.
- Probar compra, recepción duplicada, restablecimiento de propiedad y reembolso en el entorno de pruebas de Telegram. No usar ningún cobro real como prueba.
- Al desactivar, no quitar los manejadores de confirmaciones y reembolsos. No abrir una segunda factura si la primera está pendiente. Las concesiones se verifican en D1, no en la devolución del cliente.

Fuentes de integración: [Telegram Stars](https://core.telegram.org/bots/payments-stars) y [Bot API](https://core.telegram.org/bots/api).
