# Máscaras del Rex híbrido

Cinco zonas exclusivas: piel, cresta, manchas, barriga (mandíbula inferior, pecho, vientre y parte inferior de la cola) e iris. ID 0 protege uñas, dientes, pupilas, brillos o píxeles sin asignar. Los archivos PNG de máscara deben estar alineados con cada atlas final, sin compresión con pérdida ni interpolación de IDs. El rojo almacena el ID literal 0–5, verde y azul son cero, alfa almacena cobertura. Aplicar cada máscara después de generar las posturas definitivas. Una zona no puede compartir un píxel con otra. No se asignará una máscara del Rex antiguo al híbrido sin revisar la anatomía.

Pruebas unitarias sintéticas: {
  "results": [
    {
      "zone": "skin",
      "changed": 1,
      "alphaChanges": 0,
      "outsideChanges": 0
    },
    {
      "zone": "crest",
      "changed": 1,
      "alphaChanges": 0,
      "outsideChanges": 0
    },
    {
      "zone": "spots",
      "changed": 1,
      "alphaChanges": 0,
      "outsideChanges": 0
    },
    {
      "zone": "belly",
      "changed": 1,
      "alphaChanges": 0,
      "outsideChanges": 0
    },
    {
      "zone": "eyes",
      "changed": 1,
      "alphaChanges": 0,
      "outsideChanges": 0
    }
  ],
  "restored": true,
  "rejectsOutsideSilhouette": true
}

Pendiente: autoría y revisión visual de máscaras reales de las ocho variantes y 152 posiciones por variante; conexión con el panel, guardado de cuenta y protocolo online; pruebas completas en juego. El módulo aún no se importa en producción ni en la rama del juego.
