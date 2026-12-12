# Dinomundo

Videojuego móvil 2D de aventura y cuidado, construido con Phaser 3.

## Estado de la Fase 5 — motor gráfico y experiencia móvil

- Corrección del arranque: el estado de necesidades se inicializa antes de recuperar el guardado.
- Guardado persistente de nombre, aspecto, edad, necesidades, manzanas y progreso.
- Inventario de manzanas: recogerlas no alimenta automáticamente; el jugador debe ejecutar **Comer**.
- Acciones con efecto en el estado: **Comer**, **Beber**, **Bañar**, **Jugar** y **Dormir/Despertar**.
- Beber y bañarse requieren estar en la zona del riachuelo.
- Jugar y hablar requieren acercarse a los dinosaurios NPC.
- Motor actualizado a Phaser 4.3.0.\n- Mundo ampliado a 9.200 unidades con montañas, colinas y bosque con paralaje.\n- Árboles y copas quedan detrás del personaje para no ocultarlo.\n- Mandos y acciones reorganizados en una barra compacta visible en pantalla.\n- Estados emocionales dinámicos según hambre, sed, aseo, energía y diversión; animaciones al comer, beber, bañarse y jugar.\n- El río interrumpe físicamente el terreno y se cruza mediante piedras transitables.
- Terreno con capas de hierba y tierra, y árboles retirados del cauce.
- Controles táctiles de dirección, salto y navegación hacia objetivos.

## Controles

- ◀ / ▶: moverse.
- Saltar: saltar obstáculos y cruzar el río.
- Comer: consumir una manzana del inventario.
- Beber / Bañar: recuperar sed o aseo junto al río.
- Jugar / Hablar / Saludar: interactuar cerca de los NPC.
- Dormir / Despertar: recuperar energía.
- Ruta: caminar hacia el río o volver al valle.

## Pendiente antes de considerar el juego profesional terminado

- Sustituir el dinosaurio procedural por sprites originales de calidad y animaciones completas.
- Crear arte de escenarios y objetos con acabado consistente.
- Añadir niveles, misiones y obstáculos con diseño de juego.
- Completar y probar el multijugador sincronizado con varias cuentas.
- Pruebas visuales y funcionales en navegador móvil y Telegram WebView.

## Ejecutar

Servir la carpeta como sitio estático. Entrada: `index.html`.
