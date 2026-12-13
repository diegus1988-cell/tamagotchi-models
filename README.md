# CapuRex

Videojuego de aventura y cuidado 2D para móvil, construido con **Phaser 4.3.0**. El objetivo es que la mascota, el mundo y la comunidad estén vivos incluso cuando el jugador no está realizando una acción.

## Estado actual — mundo vivo y multijugador

- **Motor:** Phaser 4.3.0, renderizado WebGL/Canvas y físicas Arcade.
- **Mundo:** 14.000 unidades explorables, con valle, colinas, río transitable mediante piedras, bosque antiguo, cañón y grutas cristalinas.
- **Arte procedural mejorado:** texturas pintadas de terreno, árboles y arbustos reutilizables; capas de profundidad y paralaje; nubes y mariposas animadas; ciclo de día/noche y estrellas.
- **Mascota:** macho/hembra, color y nombre; crecimiento por edad; respiración, parpadeo, carrera, salto, sueño, felicidad y tristeza; animaciones específicas de comer, beber y bailar.
- **Necesidades y emociones:** hambre, sed, aseo, energía y felicidad modifican el estado emocional y la expresión visible.
- **Mundo con vida:** seis NPC con movimiento y animación de paseo, además de manzanas y cristales coleccionables.
- **Progresión:** misiones diarias rotativas, puntos, gemas y recompensa por completar objetivos.
- **Multijugador en tiempo real:** WebSocket con Durable Objects; presencia, avatares con el mismo dinosaurio animado, interpolación de movimiento, altura del salto, orientación, estados (correr, dormir, comer, beber, bailar), chat y gestos sincronizados.
- **Salas privadas:** el servidor emite tickets WebSocket firmados para la plaza pública o la sala individual de una parcela. La entrada de visitantes consulta el permiso `allow_visits` en D1; el dueño puede entrar en su propia sala.
- **Vínculo con la mascota:** panel de conversación privada conectado a `/api/chat` y `/api/chat/history`; la IA responde en primera persona según sus necesidades, estado de ánimo y recuerdos de la conversación, y el historial se recupera desde D1.
- **Comunidad:** directorio de dinosaurios registrados mediante `/api/friends`; saludos, abrazos y juegos entre mascotas con `/api/visit`; chat público de plaza y compartir el acceso desde Telegram o el menú nativo.
- **Privacidad de visitas:** preferencia guardada en D1 mediante `/api/social/settings`; al desactivarla, el servidor rechaza nuevas visitas e intentos de abrir la sala privada y cierra las conexiones de visitantes que ya estén dentro.
- **Parcelas persistentes:** `/api/plot` guarda el refugio, decoración y zona especial en D1 por jugador. `/api/plot/visit` entrega el diseño solo si las visitas están permitidas; el panel social permite abrir la sala privada del jugador.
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
- Convertir el diseño de parcela en un escenario 2D propio dentro de Phaser (ahora el diseño se guarda en D1 y las salas son aisladas, pero la sala aún utiliza el mapa general; falta dibujar refugio, decoración, límites y puntos de interacción dentro de esa escena).
- Añadir invitaciones privadas con aceptación/revocación y notificación al dueño cuando llega una visita.
- Añadir chat privado entre usuarios, solicitudes de amistad y bloqueo/reportes.
- Implementar perfiles, solicitudes de match mutuas, compatibilidad y reproducción de dinosaurios con confirmación de ambos jugadores, límites de edad de la mascota y gestión de huevos/crías.
- Añadir chat privado entre usuarios, notificaciones proactivas generadas por el estado emocional de la mascota y moderación/reportes antes de abrirlo a una comunidad grande.

**Estado de despliegue y pruebas:** `index.html`, `styles.css` y `src/game.js` se sirven desde la rama `main` de GitHub mediante el Worker `tamagotchi-3d`. El Worker está desplegado con D1 y Durable Object `PetLiveRoom`; se han desplegado las rutas de parcelas y salas privadas. Se verificó la sintaxis de `src/game.js`, ausencia de IDs HTML duplicados, existencia de la tabla `pet_plots` en D1 y despliegue activo del Worker. No se ha podido completar una prueba visual real en Telegram con dos cuentas; la salida pública del Worker no fue accesible desde el entorno de verificación.

## Ejecutar

Servir la carpeta como sitio estático. Entrada: `index.html`.


## Clima local, refugio y animación de la mascota (12-12-2026)

- El botón **Clima local** solicita permiso de geolocalización en el dispositivo; las coordenadas se usan solo en el navegador para consultar Open-Meteo y no se envían al servidor del juego.
- Se consultan condiciones actuales, temperatura, nubosidad, precipitación, viento, dirección del viento, zona horaria e indicador día/noche. Actualización cada 15 minutos.
- El escenario representa sol/luna según la luz local, nubosidad variable, lluvia/nieve y ráfagas de viento; dentro de casa se ocultan los efectos de intemperie.
- La casa del jugador tiene exterior e interior, cama, ventana e iluminación cálida. Se accede desde el botón **Mi casa** al acercarse a la cabaña del valle. Dormir en la cama recupera energía más rápido y ralentiza el desgaste de hambre y sed.
- Dino incorpora inercia de movimiento, sombra dinámica, partículas de polvo al correr, compresión al aterrizar y movimiento de cola en reposo.
- Verificación estática: sintaxis JS correcta, IDs HTML sin duplicados y controles/funciones de clima y refugio presentes. La prueba visual y la concesión real de geolocalización deben completarse en un dispositivo Telegram/Android.


## Casa interactiva y refugio autónomo (12-12-2026)

- La casa incluye editor de decoración para alfombra, planta, lámpara, juguete y estantería; cada elemento se puede activar/guardar.
- Los muebles se pueden arrastrar dentro de la habitación. La posición y selección se guardan en localStorage y Telegram CloudStorage, con compatibilidad con el formato anterior de preferencias.
- Dino camina hasta la cama antes de acostarse y reproduce la animación de sueño.
- Con meteorología local activa, ante tormenta, lluvia muy intensa o viento de 55 km/h o más, Dino intenta volver a casa automáticamente si está a menos de 2.200 unidades del refugio. Si está más lejos, avisa al jugador.
- Verificación estática adicional: sintaxis JS correcta, IDs HTML únicos, controles de decoración presentes, eventos de arrastre y persistencia presentes, animación `dino-sleep` existente y lógica de refugio integrada. No se ha realizado una prueba visual real en Telegram.


## Correcciones de interfaz y sesiones duplicadas (12-12-2026)

- El editor de muebles de la casa queda reducido a un botón; sus opciones aparecen solo al expandirlo y se pueden cerrar.
- El indicador meteorológico pasa al encabezado del juego y deja libre el área del mundo.
- El chat de la plaza se presenta como una capa independiente dentro del mundo, con su propio encabezado, lista de mensajes y campo de envío; ya no se mezcla con la botonera de acciones.
- Cierre del chat con su botón, Escape, botón Atrás de Telegram y navegación atrás del navegador; el botón Atrás de Telegram se muestra mientras hay un panel abierto.
- El cliente conserva una sola instancia Phaser por página. El Durable Object cierra una conexión anterior del mismo jugador y no anuncia su salida si otra sesión del mismo UID sigue conectada.
- Validación estática: JavaScript compila, HTML sin IDs duplicados. Despliegue Worker actualizado; no se ha podido probar la interfaz visual en un dispositivo Telegram real ni dos cuentas/sesiones simultáneas desde aquí.

### Clima compartido y estado del bot

El clima del mundo bebe de las observaciones METAR del [aeropuerto de Valencia (LEVC), distribuidas por NOAA/NWS AWC](https://aviationweather.gov/data/api/). El servidor comparte el reloj y los momentos aproximados de salida y puesta del sol; no solicita la ubicación de los jugadores. Las observaciones antiguas no se presentan como actuales. La sensación de Dino depende de la exposición, viento, humedad y edad. En Telegram, `/estado` en privado devuelve el último estado reciente que su propia partida haya sincronizado. Las cifras térmicas son reglas del juego, no recomendaciones médicas.

Las plazas en directo se asignan por el país estimado de la conexión, sin pedir ubicación del dispositivo. Si no se conoce, se utiliza Internacional. La asignación la hace el servidor y queda incluida en el pase firmado de conexión. Las parcelas privadas y el progreso de cada mascota no dependen de la plaza pública.

### Juegos, visitas y familia

La plaza de cada país ofrece chat general con nombre y sexo del avatar, y chat privado entre mascotas presentes en la misma zona. Los mensajes privados se entregan solo a la pareja de sockets y no se guardan en la base de datos. Pelota, saltos, imitación y piedra, papel o tijera son partidas de dos con invitación y turnos. Las recompensas de juego tienen límites por jugador, pareja, modo y día. Las estrellas de juego son un saldo diferente de Telegram Stars.

Una visita confirmada a una Tierra ajena cuesta un diamante del juego; la vista previa y la reconexión de la misma visita no vuelven a cobrar. Una broma en la Tierra cuesta una estrella ganada jugando. Se puede desactivar, y las visitas admiten todos, solo amigos o nadie. Las ayudas y los tomates regalados requieren amistad aceptada. Las parejas son mutuas; jugar juntos suma cariño y cada bebé requiere una nueva aceptación de los dos. La familia compartida es privada.

### Accesos públicos de CapuRex

- Acceso e instalación: https://capurex.lalibertadmovil.workers.dev/acceso
- Invitación al bot: https://capurex.lalibertadmovil.workers.dev/invitar
- Plaza online: https://capurex.lalibertadmovil.workers.dev/plaza
- Navegador: https://capurex.lalibertadmovil.workers.dev/jugar

La puerta pública solo sirve la página e iconos y redirige a la entrada vigente. La partida conserva su origen anterior para mantener los datos locales de los accesos ya instalados. El módulo `worker-addons/capurex-access.mjs` se despliega como un Worker sin secretos, con el enlace de servicio `GAME` al Worker de juego.

El bot nuevo abre la Mini App en /play. Las partidas anteriores se transfieren solo después de abrir la copia original con la misma cuenta. Las rutas administrativas y webhooks no se exponen desde el acceso público.
