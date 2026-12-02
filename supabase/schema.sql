-- Referencia: esto ya está aplicado en el proyecto Supabase bitacora-boletos (tablas con prefijo dc_).
-- DeepCatch Market — esquema de base de datos (Supabase / Postgres)
-- Cuentas con Supabase Auth; productos públicos; carrito y pedidos privados por usuario (RLS).

create table public.dc_productos (
  id          text primary key,
  nombre      text not null,
  categoria   text not null check (categoria in ('pez','crustaceo','molusco')),
  cientifico  text not null,
  lugar       text not null,
  lote        text not null unique,
  precio      integer not null check (precio > 0),
  cooperativa text not null,
  captura     text not null,
  aclimatacion text not null,
  cuidados    text not null,
  tags        text[] not null default '{}',
  img         text not null,
  disponible  boolean not null default true,
  orden       integer not null default 0
);

create table public.dc_perfiles (
  id      uuid primary key references auth.users(id) on delete cascade,
  nombre  text, tel text, dir text, ciudad text, estado text, cp text,
  updated_at timestamptz not null default now()
);

create table public.dc_carrito (
  user_id     uuid not null references auth.users(id) on delete cascade,
  producto_id text not null references public.dc_productos(id) on delete cascade,
  agregado_en timestamptz not null default now(),
  primary key (user_id, producto_id)
);

create table public.dc_pedidos (
  id        text primary key,
  user_id   uuid not null references auth.users(id) on delete cascade default auth.uid(),
  fecha     timestamptz not null default now(),
  subtotal  integer not null,
  envio     integer not null,
  total     integer not null,
  metodo    text not null,
  cliente   jsonb not null
);

create table public.dc_pedido_items (
  pedido_id   text not null references public.dc_pedidos(id) on delete cascade,
  producto_id text not null references public.dc_productos(id),
  nombre      text not null,
  lote        text not null,
  precio      integer not null,
  img         text not null,
  primary key (pedido_id, producto_id)
);

alter table public.dc_productos     enable row level security;
alter table public.dc_perfiles      enable row level security;
alter table public.dc_carrito       enable row level security;
alter table public.dc_pedidos       enable row level security;
alter table public.dc_pedido_items  enable row level security;

create policy "dc productos visibles" on public.dc_productos for select using (true);
create policy "perfil propio" on public.dc_perfiles for all to authenticated
  using ((select auth.uid()) = id) with check ((select auth.uid()) = id);
create policy "carrito propio" on public.dc_carrito for all to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "pedidos propios (lectura)" on public.dc_pedidos for select to authenticated
  using ((select auth.uid()) = user_id);
create policy "items de pedidos propios (lectura)" on public.dc_pedido_items for select to authenticated
  using (exists (select 1 from public.dc_pedidos p where p.id = pedido_id and p.user_id = (select auth.uid())));

-- Los pedidos se crean solo por esta función: valida el carrito en el servidor,
-- calcula el total con precios reales y evita que un ejemplar se compre dos veces.
create or replace function public.dc_crear_pedido(p_metodo text, p_cliente jsonb)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  uid uuid := auth.uid();
  n int; sub int; nuevo text;
begin
  if uid is null then raise exception 'Inicia sesión para comprar'; end if;
  select count(*), coalesce(sum(p.precio),0) into n, sub
    from dc_carrito c join dc_productos p on p.id = c.producto_id
   where c.user_id = uid and p.disponible;
  if n = 0 then raise exception 'Tu carrito está vacío o los ejemplares ya no están disponibles'; end if;
  if (select count(*) from dc_carrito where user_id = uid) <> n then
    raise exception 'Algún ejemplar de tu carrito ya no está disponible';
  end if;
  nuevo := 'DCM-' || to_char(now() at time zone 'America/Mexico_City','YYMMDD') || '-' ||
           lpad((select count(*)+1 from dc_pedidos where fecha::date = current_date)::text, 2, '0');
  insert into dc_pedidos(id,user_id,subtotal,envio,total,metodo,cliente) values (nuevo, uid, sub, 1800, sub+1800, p_metodo, p_cliente);
  insert into dc_pedido_items(pedido_id,producto_id,nombre,lote,precio,img)
    select nuevo,p.id,p.nombre,p.lote,p.precio,p.img from dc_carrito c join dc_productos p on p.id=c.producto_id where c.user_id=uid;
  update dc_productos set disponible = false where id in (select producto_id from dc_carrito where user_id = uid);
  delete from dc_carrito where user_id = uid;
  return nuevo;
end $$;
revoke all on function public.dc_crear_pedido(text, jsonb) from public, anon;
grant execute on function public.dc_crear_pedido(text, jsonb) to authenticated;

-- Productos iniciales
insert into public.dc_productos (id,nombre,categoria,cientifico,lugar,lote,precio,cooperativa,captura,aclimatacion,cuidados,tags,img) values
('rape-negro','Rape negro','pez','Lophius budegassa','Bahía de La Paz, BCS','MX-BCS-042',8900,'Mar Abierto','14 nov','Aclimatado 17 nov · 18 °C · bienestar verificado','Agua fría · luz tenue · nivel experto','{"AGUA FRÍA","LUZ TENUE","EXPERTO"}','img/rape-negro.jpg'),
('pez-linterna','Pez linterna','pez','Myctophidae','Mar de Cortés, SIN','MX-SIN-118',7200,'Pescadores de Mazatlán','12 nov','Aclimatado 15 nov · 8 °C · bienestar verificado','Agua fría · luz tenue · nivel intermedio','{"AGUA FRÍA","LUZ TENUE","INTERMEDIO"}','img/pez-linterna.jpg'),
('camaron-cristal','Camarón cristal','crustaceo','Caridea','Costa de Nayarit, NAY','MX-NAY-031',6400,'Costa Nayarit','13 nov','Aclimatado 16 nov · 14 °C · bienestar verificado','Agua fría · rocas y sombra · nivel intermedio','{"AGUA FRÍA","ROCAS Y SOMBRA","INTERMEDIO"}','img/camaron-cristal.jpg'),
('pulpo-rojo','Pulpo rojo','molusco','Octopus rubescens','La Paz, BCS','MX-BCS-087',5800,'Arrecife Rojo','14 nov','Aclimatado 17 nov · 16 °C · bienestar verificado','Agua fría · cuevas y refugios · nivel experto','{"AGUA FRÍA","REFUGIOS","EXPERTO"}','img/pulpo-rojo.jpg'),
('pez-sable','Pez sable','pez','Trichiurus lepturus','Manzanillo, COL','MX-COL-016',7600,'Pacífico Colima','13 nov','Aclimatado 16 nov · 12 °C · bienestar verificado','Agua fría · luz tenue · nivel experto','{"AGUA FRÍA","LUZ TENUE","EXPERTO"}','img/pez-sable.jpg'),
('langosta-azul','Langosta azul','crustaceo','Panulirus inflatus','Guaymas, SON','MX-SON-204',11200,'Golfo de California','15 nov','Aclimatado 18 nov · 15 °C · bienestar verificado','Agua fría · cuevas y rocas · nivel experto','{"AGUA FRÍA","CUEVAS Y ROCAS","EXPERTO"}','img/langosta-azul.jpg'),
('calamar-diamante','Calamar diamante','molusco','Thysanoteuthis rhombus','Huatulco, OAX','MX-OAX-055',5300,'Huatulco Mar','16 nov','Aclimatado 19 nov · 17 °C · bienestar verificado','Agua fría · corriente suave · nivel intermedio','{"AGUA FRÍA","CORRIENTE SUAVE","INTERMEDIO"}','img/calamar-diamante.jpg'),
('merluza-negra','Merluza negra','pez','Merluccius hubbsi','Golfo de México, VER','MX-VER-066',8100,'Golfo Veracruz','15 nov','Aclimatado 18 nov · 10 °C · bienestar verificado','Agua fría · luz tenue · nivel intermedio','{"AGUA FRÍA","LUZ TENUE","INTERMEDIO"}','img/merluza-negra.jpg');

-- Orden del catálogo y permisos mínimos para la API (la seguridad real la dan las políticas RLS)
update public.dc_productos set orden = v.o from (values ('rape-negro',1),('pez-linterna',2),('camaron-cristal',3),('pulpo-rojo',4),('pez-sable',5),('langosta-azul',6),('calamar-diamante',7),('merluza-negra',8)) as v(id,o) where dc_productos.id = v.id;
grant select on public.dc_productos to anon, authenticated;
grant select, insert, update, delete on public.dc_carrito to authenticated;
grant select, insert, update on public.dc_perfiles to authenticated;
grant select on public.dc_pedidos to authenticated;
grant select on public.dc_pedido_items to authenticated;

-- ===== Migración posterior: stock por producto y cantidades (ya aplicada) =====
-- dc_productos.stock reemplaza a "disponible" (un producto está disponible si stock > 0).
-- dc_carrito.cantidad y dc_pedido_items.cantidad guardan cuántos ejemplares se piden.
-- dc_crear_pedido bloquea los productos del carrito, rechaza cantidades mayores al stock,
-- calcula el total con precio * cantidad y descuenta el stock en una sola transacción.
-- Stock inicial: rape-negro 8, pez-linterna 15, camaron-cristal 20, pulpo-rojo 10,
--                pez-sable 12, langosta-azul 6, calamar-diamante 14, merluza-negra 12.
-- Para reponer inventario:  update public.dc_productos set stock = stock + 10 where id = 'rape-negro';
