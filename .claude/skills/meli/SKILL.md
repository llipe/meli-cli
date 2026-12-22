---
name: meli
description: Opera la tienda de Mercado Libre Chile con el CLI meli. Úsala para crear o editar archivos de producto, publicar, cambiar precio o stock, pausar, reactivar o cerrar publicaciones, y revisar ventas o preguntas.
---

# Operar Mercado Libre con `meli`

Usa `--json` antes del comando (`meli --json status`) y revisa el código de salida: 0 bien, 1 error, 2 falta confirmar y no se aplicó nada, 3 Felipe tiene que iniciar sesión.

## Publicar un producto

1. Pide a Felipe lo que falte: qué es, marca, modelo, código de barras, precio, stock, medidas y peso del paquete, garantía y fotos.
2. Categoría: `meli --json categories search "<título>"`, y luego `meli --json categories show <id>` para los atributos obligatorios.
3. Copia `products/_plantilla.yaml` a `products/<sku>.yaml` y complétalo. Fotos en `images/<sku>/`.
4. `meli validate <sku>` hasta que no queden errores. Cuéntale los avisos.
5. `meli apply <sku>` muestra la vista previa y un id. Enséñasela completa a Felipe.
6. Con su sí a esa vista previa: `meli apply <sku> --confirm <id>`. Si dice que algo cambió, vuelve al paso 5.
7. Propón un commit con el YAML, las fotos y `state/`.

## Cambios

| Quiere | Comando |
|---|---|
| Cambiar nombre, ficha, fotos o descripción | editar el YAML, luego `plan` y `apply` |
| Cambiar precio | `meli price <sku> <pesos>` |
| Cambiar stock | `meli stock <sku> <cantidad>` |
| Pausar o reactivar | `meli pause <sku>`, `meli activate <sku>` |
| Cerrar (definitivo) | `meli close <sku>` |
| Tomar una publicación que ya existe | `meli items`, crear el YAML, `meli link <sku> <item_id>`, `meli plan <sku>` |

`apply` nunca cambia el stock de algo ya publicado, porque las ventas lo van bajando. El stock que se envía es el total disponible, no lo que se suma: mira `meli status` antes.

Con `"needs_confirmation": true` no se aplicó nada: muestra los `steps` y espera el sí.

## Ventas y preguntas

- `meli --json orders --days 7`, `meli --json order <id>`. No despachar órdenes con el tag `fraud_risk_detected`.
- `meli --json questions`. Redacta la respuesta, muéstrala y responde con `meli answer <id> "<texto>"` más su confirmación.

## Problemas

- "pudo haberse creado": no repitas a ciegas. Mira `meli items` y usa `link` o `unlink`.
- "ya existe ... con este sku": enlázala, no publiques otra.
- Pruebas: usa siempre `--profile test`, con `profile: test` en el archivo y el nombre "Item de Prueba - Por favor, NO OFERTAR".
