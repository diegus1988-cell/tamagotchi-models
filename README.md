# Tamagotchi 3D — Model assets

Repositorio público para los modelos 3D originales del minijuego de Telegram.

## Requisitos de cada mascota
- Archivo principal en formato GLB.
- Personaje original, reconocible por su silueta y no construido con primitivas básicas.
- Malla optimizada para móvil, materiales PBR y texturas incluidas.
- Origen centrado, escala coherente y orientación frontal consistente.
- Rig y clips de animación cuando el tipo de criatura lo permita (idle, walk/run, happy, sleep).
- El fondo y los escenarios son independientes: nunca deben formar parte del modelo ni bloquear la interacción.

## Estructura prevista

```
models/
  unicorn.glb
  fox.glb
  dragon.glb
  ...
previews/
  ...
manifest.json
prompts/
  creatures.md
```

## Estado
Los modelos todavía no se han generado ni subido. La clave de Tripo está configurada como secreto en Cloudflare; nunca debe guardarse aquí ni en el código del cliente.

## Integración
El juego carga los GLB desde una ruta pública estable. No se deben enlazar URLs temporales de descarga de Tripo como almacenamiento permanente.

## Proveedor
Tripo API v3: https://developers.tripo3d.ai/en/docs/quick-start
