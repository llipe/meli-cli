#!/usr/bin/env node
import { Command, InvalidArgumentError } from "commander";
import * as c from "./commands.js";
import { checkProfile } from "./config.js";
import { EXIT, MeliError } from "./errors.js";

const integer = (min: number) => (v: string) => {
  const n = Number(v);
  if (!/^\d+$/.test(v) || n < min) throw new InvalidArgumentError(`debe ser un entero desde ${min}, sin puntos ni signo $`);
  return n;
};

const program = new Command("meli")
  .description("Publica y gestiona productos en Mercado Libre Chile desde archivos")
  .option("--profile <nombre>", "cuenta a usar; cada perfil tiene su sesión y su archivo en state/", process.env.MELI_PROFILE ?? "default")
  .option("--json", "salida JSON por stdout", false)
  .showHelpAfterError("(usa --help para ver las opciones)")
  .addHelpText(
    "after",
    `
Los comandos que escriben en Mercado Libre muestran primero una vista previa.
En una terminal preguntan antes de aplicar; sin terminal, exigen --confirm <id>.

Códigos de salida: 0 bien, 1 error, 2 falta confirmar (no se aplicó nada), 3 hay que iniciar sesión.`,
  );

const g = (): c.Globals => {
  const o = program.opts<c.Globals>();
  return { profile: checkProfile(o.profile), json: o.json };
};
const writes = (cmd: Command) => cmd.option("--confirm <id>", "aplica la vista previa con ese id");

const auth = program.command("auth").description("Aplicación y sesión");
auth.command("setup").description("guarda App ID y Secret Key fuera del repo").action(() => c.authSetup());
auth.command("login").description("autoriza la aplicación en tu cuenta").action(() => c.authLogin(g()));
auth.command("status").description("cuenta activa y vigencia del token").action(() => c.authStatus(g()));
auth.command("logout").description("borra la sesión de este equipo").action(() => c.authLogout(g()));

const categories = program.command("categories").description("Categorías y atributos");
categories.command("search <texto>").description("categorías sugeridas para un título").action((t: string) => c.categoriesSearch(g(), t));
categories
  .command("show <id>")
  .description("límites y atributos obligatorios")
  .option("--all", "incluye los atributos opcionales", false)
  .action((id: string, o: { all: boolean }) => c.categoriesShow(g(), id, o.all));

program
  .command("validate [skus...]")
  .description("revisa los archivos, la categoría y el validador de Mercado Libre (no publica)")
  .option("--offline", "solo revisa los archivos", false)
  .action((s: string[], o: { offline: boolean }) => c.validate(g(), s, o.offline));
program
  .command("payload [skus...]")
  .description("muestra el JSON que se enviaría a POST /items")
  .option("--legacy", "modelo anterior, con title en vez de family_name", false)
  .action((s: string[], o: { legacy: boolean }) => c.payload(g(), s, o.legacy));
program
  .command("plan [skus...]")
  .description("diferencias entre los archivos y Mercado Libre")
  .option("--pictures", "reenviar las fotos", false)
  .action((s: string[], o: { pictures: boolean }) => c.planCmd(g(), s, o));
writes(program.command("apply [skus...]").description("publica lo nuevo y actualiza lo que cambió").option("--pictures", "reenviar las fotos", false)).action(
  (s: string[], o: { pictures: boolean; confirm?: string }) => c.applyCmd(g(), s, o),
);

program.command("status [skus...]").description("estado de tus productos").action((s: string[]) => c.status(g(), s));
program
  .command("items")
  .description("todas las publicaciones de la cuenta, enlazadas o no")
  .option("--status <estado>", "active, paused, closed…")
  .action((o: { status?: string }) => c.items(g(), o.status));
program.command("link <sku> <item_id>").description("asocia un archivo a una publicación existente").action((s: string, i: string) => c.link(g(), s, i));
program.command("unlink <sku>").description("olvida la publicación de un sku (solo local)").action((s: string) => c.unlink(g(), s));

writes(program.command("pause <skus...>").description("pausa publicaciones")).action((s: string[], o: c.Confirm) => c.lifecycle(g(), "pause", s, o));
writes(program.command("activate <skus...>").description("reactiva publicaciones pausadas")).action((s: string[], o: c.Confirm) => c.lifecycle(g(), "activate", s, o));
writes(program.command("close <skus...>").description("cierra publicaciones; es definitivo")).action((s: string[], o: c.Confirm) => c.lifecycle(g(), "close", s, o));
writes(program.command("price <sku>").description("cambia el precio y el archivo").argument("<pesos>", "entero", integer(1))).action(
  (s: string, n: number, o: c.Confirm) => c.setPrice(g(), s, n, o),
);
writes(program.command("stock <sku>").description("cambia el stock y el archivo").argument("<cantidad>", "entero", integer(0))).action(
  (s: string, n: number, o: c.Confirm) => c.setStock(g(), s, n, o),
);

program
  .command("orders")
  .description("ventas, de la más reciente a la más antigua")
  .option("--status <estado>", "paid, cancelled…")
  .option("--days <n>", "solo los últimos n días", integer(1))
  .option("--limit <n>", "máximo a mostrar", integer(1), 50)
  .action((o: { status?: string; days?: number; limit: number }) => c.orders(g(), o));
program.command("order <id>").description("detalle completo de una venta (JSON)").action((id: string) => c.order(g(), id));

program
  .command("questions")
  .description("preguntas sin responder")
  .option("--all", "incluye las respondidas", false)
  .option("--sku <sku>", "solo de un producto")
  .option("--limit <n>", "máximo a mostrar", integer(1), 50)
  .action((o: { all: boolean; sku?: string; limit: number }) => c.questions(g(), o));
writes(program.command("answer <pregunta_id> <texto>").description("responde una pregunta")).action((id: string, t: string, o: c.Confirm) => c.answer(g(), id, t, o));

writes(program.command("test-user").description("crea un usuario de test desde tu cuenta real")).action((o: c.Confirm) => c.testUserCreate(g(), o));

program.parseAsync().catch((e: unknown) => {
  if (!(e instanceof MeliError)) throw e;
  if (e.message) {
    if (program.opts<c.Globals>().json) process.stdout.write(JSON.stringify({ error: e.message, details: e.details }, null, 2) + "\n");
    else process.stderr.write(`${e.message}\n`);
  }
  process.exitCode = e.exitCode ?? EXIT.error;
});
