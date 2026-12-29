# meli-cli

Publica y gestiona productos en Mercado Libre Chile desde archivos versionados, a mano o con Claude Code.

Cada producto es un YAML en `products/`. `meli` lo compara con Mercado Libre, te muestra qué cambiaría y lo aplica solo si confirmas.

## 1. Instalar

Necesitas Node 22.12 o superior.

```bash
git clone git@github.com:llipe/meli-cli.git && cd meli-cli
npm install
npm link        # deja disponible el comando meli (si pide permisos, usa npx meli)
```

## 2. Crear la aplicación en Mercado Libre

Hazlo primero: Mercado Libre la revisa en hasta 3 días hábiles y antes de eso no se puede iniciar sesión.

1. Entra al DevCenter de Chile, https://developers.mercadolibre.cl/devcenter/, **con la cuenta que va a vender**. Las aplicaciones no se pueden traspasar a otra cuenta.
2. Crea una aplicación. El formulario pide propósito, cantidad de usuarios, uso previsto, una descripción de hasta 200 caracteres y un enlace que presente la aplicación (sirve este repositorio si es público). Describe bien qué hace: si la rechazan, no informan el motivo.
3. **Redirect URI:** una URL https de un dominio tuyo, por ejemplo `https://meli.tudominio.cl/callback`. El formulario no acepta localhost. No tiene que existir una página ahí: el código de autorización se lee de la barra de direcciones. Ese código llega al servidor de esa URL, así que conviene un subdominio que no apunte a un servidor ajeno; por ejemplo, un registro `A` a `127.0.0.1`.
4. **Flujos OAuth:** Authorization Code y Refresh Token (sin este, la sesión dura 6 horas). Client Credentials no se usa.
5. **PKCE:** activado.
6. **Negocios:** Mercado Libre.
7. **Permisos:** Publicación y sincronización, y Comunicaciones pre y post ventas, con lectura y escritura. Ventas y envíos, solo lectura. El resto, sin acceso.
8. **Notificaciones:** sin tópicos ni URL; este CLI no las usa.

## 3. Iniciar sesión

```bash
meli auth setup    # App ID, Secret Key y Redirect URI
meli auth login    # te da una URL; autorizas y pegas la dirección a la que llegaste
meli auth status
```

La Secret Key y los tokens quedan en `~/.config/meli-cli/`, fuera del repo, en texto plano y legibles solo por tu usuario. Ten el disco cifrado (FileVault). El token dura 6 horas y se renueva solo; si no lo usas en meses, hay que volver a entrar.

## 4. Publicar

```bash
meli categories search "nombre del producto"
meli categories show MLC1234
cp products/_plantilla.yaml products/mi-sku.yaml    # y complétalo
meli validate mi-sku
meli apply mi-sku
git add products images state && git commit -m "Publica mi-sku"
```

`meli validate --offline` revisa los archivos sin conexión ni sesión, y `meli payload mi-sku` muestra el JSON que se enviaría.

## Comandos

| Comando | Qué hace |
|---|---|
| `validate`, `payload`, `plan` | revisar sin cambiar nada |
| `apply` | publicar lo nuevo y actualizar lo que cambió |
| `price <sku> <pesos>`, `stock <sku> <n>` | cambiar en Mercado Libre y en el archivo |
| `pause`, `activate`, `close` | ciclo de vida; cerrar es definitivo |
| `status`, `items` | tus productos, o todas las publicaciones de la cuenta |
| `link`, `unlink` | asociar un archivo a una publicación que ya existe |
| `orders`, `order <id>` | ventas |
| `questions`, `answer <id> "texto"` | preguntas de compradores |

`meli --help` tiene el detalle, y `--json` da salida para scripts y agentes.

## Cómo te protege

- **Confirmación:** en la terminal pregunta antes de escribir. Sin terminal, como en Claude Code, exige `--confirm <id>`, y ese id solo sirve para la vista previa que se mostró.
- **Stock:** `apply` no toca el stock de lo ya publicado, para no reponer unidades que se vendieron.
- **Duplicados:** antes de publicar busca el sku en tu cuenta. Si se corta la conexión al publicar, no reintenta a ciegas.
- **Cuentas:** cada perfil queda atado a una cuenta. Con otra sesión, se niega a operar.

## Probar sin riesgo

Mercado Libre no tiene sandbox: las pruebas van en producción, con usuarios de test, que no pagan cargos.

```bash
meli test-user                      # desde tu cuenta real; guarda la clave en ~/.config/meli-cli
meli --profile test auth login      # entra con ese usuario en una ventana privada
meli --profile test apply prueba
```

En el archivo de la prueba pon `profile: test`, para que nunca se publique en tu cuenta real, y `name: Item de Prueba - Por favor, NO OFERTAR`. No la compres ni preguntes con tu cuenta real: puede activar el antifraude y bloquearla.

## Con Claude Code

Abre `claude` en esta carpeta y pídele, por ejemplo, "publica el producto de estas fotos" o "¿qué preguntas tengo?". `CLAUDE.md` y la skill `meli` le dicen cómo operar, y `.claude/settings.json` hace que pida permiso en cada comando con `--confirm`.

## Límites

- Una publicación por archivo. Para variantes (color, tamaño), un archivo por variante con el mismo `name`: Mercado Libre las agrupa.
- Sin promociones, publicidad, mensajería posventa, reclamos, etiquetas de despacho ni facturación.
- No cambia la categoría de algo ya publicado.

## Desarrollo

`npm test` corre todo contra un servidor simulado; no toca Mercado Libre.
