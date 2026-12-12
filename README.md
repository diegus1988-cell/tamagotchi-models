# Dinomundo

Videojuego de aventura y cuidado 2D para móvil, construido con **Phaser 4.3.0**. El objetivo es que la mascota, el mundo y la comunidad estén vivos incluso cuando el jugador no está realizando una acción.

## Estado actual — mundo vivo y multijugador

- **Motor:** Phaser 4.3.0, renderizado WebGL/Canvas y físicas Arcade.
- **Mundo:** 14.000 unidades explorables, con valle, colinas, río transitable mediante piedras, bosque antiguo, cañón y grutas cristalinas.
- **Arte procedural mejorado:** texturas pintadas de terreno, árboles y arbustos reutilizables; capas de profundidad y paralaje; nubes y mariposas animadas; ciclo de día/noche y estrellas.
- **Mascota:** macho/hembra, color y nombre; crecimiento por edad; respiración, parpadeo, carrera, salto, sueño, felicidad y tristeza; animaciones específicas de comer, beber y bailar.
- **Necesidades y emociones:** hambre, sed, aseo, energía y felicidad modifican el estado emocional y la expresión visible.
- **Mundo con vida:** seis NPC con movimiento y animación de paseo, además de manzanas y cristales coleccionables.
- **Progresión:** misiones diarias rotativas, puntos, gemas y recompensa por completar objetivos.
- **Multijugador en tiempo real:** WebSocket con Durable Objects; presencia, avatares de otros jugadores, sincronización de posición, saludos, bailes, chat de plaza e historial breve de mensajes.
- **Vínculo con la mascota:** panel de conversación privada conectado a `/api/chat` y `/api/chat/history`; la IA responde en primera persona según sus necesidades, estado de ánimo y recuerdos de la conversación, y el historial se recupera desde D1.
- **Comunidad:** directorio de dinosaurios registrados mediante `/api/friends`; saludos, abrazos y juegos entre mascotas con `/api/visit`; chat público de plaza y compartir el acceso desde Telegram o el menú nativo.
- **Privacidad de visitas:** preferencia guardada en D1 mediante `/api/social/settings`; al desactivar visitas, el servidor rechaza las interacciones entrantes aunque otro jugador intente llamar directamente al endpoint.
- **Interfaz social:** panel unificado con pestañas para mascota, jugadores e invitaciones, diseñado para móvil. El identificador de presencia se deriva mediante HMAC para no publicar el ID numérico de Telegram. El servidor limita la frecuencia de mensajes, gestos y actualizaciones de posición.
- **Guardado:** aspecto, necesidades, edad, inventario, gemas y posición del mundo en almacenamiento local y Telegram CloudStorage, con recuperación de versiones anteriores.
- **Interfaz móvil:** cruceta, salto independiente, acciones visibles, contador de jugadores, misión y chat dentro del área de juego.

## Acciones

- **Mover / Saltar:** explorar el mundo y cruzar el río.
- **Comer:** consumir una manzana recogida.
- **Beber / Bañar:** recuperar sed y aseo junto al riachuelo.
- **Jugar:** divertirse con un NPC cercano.
- **Dormir / Despertar:** recuperar energía.
- **Ruta:** caminar hacia el siguiente punto de interés.
- **Saludar:** interactuar con NPC y enviar un gesto a jugadores conectados.
- **Hablar:** abrir el chat compartido de la plaza.

## Pendiente antes de considerarlo terminado

- Sustituir parte del arte procedural por sprites y escenarios originales de nivel comercial, manteniendo una dirección artística coherente.
- Añadir más actividades, retos cooperativos, eventos temporales y personalización desbloqueable.
- Probar la conexión con varias cuentas reales de Telegram, incluida reconexión, concurrencia y pérdida de cobertura.
- Probar visualmente controles, rendimiento, guardado y WebView en distintos móviles.
- Crear terrenos privados persistentes por jugador en el servidor y un sistema de invitaciones con aceptación/revocación. El editor de terreno ya guarda localmente y sincroniza con Telegram CloudStorage cuando está disponible, pero todavía no crea una parcela aislada en el servidor.
- Añadir chat privado entre usuarios, solicitudes de amistad y bloqueo/reportes.
- Implementar perfiles, solicitudes de match mutuas, compatibilidad y reproducción de dinosaurios con confirmación de ambos jugadores, límites de edad de la mascota y gestión de huevos/crías.
- Añadir chat privado entre usuarios, notificaciones proactivas generadas por el estado emocional de la mascota y moderación/reportes antes de abrirlo a una comunidad grande.

**Estado de pruebas:** JavaScript validado sintácticamente. La interfaz se sirve desde GitHub a través de un Worker configurado anteriormente, pero no se ha podido verificar ni modificar ese Worker desde la cuenta Cloudflare conectada actualmente (el Worker `tamagotchi-3d` no aparece en ella). Por tanto, las rutas de servidor, las interacciones en tiempo real y la persistencia D1 necesitan una comprobación en la cuenta que aloja realmente el Worker. No se ha realizado una prueba real con varias cuentas y dispositivos.

## Ejecutar

Servir la carpeta como sitio estático. Entrada: `index.html`.
