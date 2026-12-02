# DeepCatch Market

Tienda en línea de mariscos de aguas profundas: catálogo, carrito, registro de usuarios y pedidos con inventario en tiempo real.

**Demo en línea:** https://nicolasriverapalacios-maker.github.io/deepcatch-market/

> **Demo educativa:** no se hacen cobros reales y el formulario de tarjeta solo valida el formato; los datos de la tarjeta no se guardan.

## Funciones

- Catálogo de productos cargado desde la base de datos.
- Carrito que se guarda por usuario.
- Registro e inicio de sesión.
- Checkout con validación del número de tarjeta (algoritmo de Luhn). Es una demo: no se hacen cobros reales.
- Existencias que se actualizan en vivo cuando otra persona compra.

## Tecnologías

- HTML, CSS y JavaScript sin frameworks
- Bootstrap 5
- Supabase (PostgreSQL, autenticación, tiempo real)
- Seguridad por filas (RLS) en todas las tablas
- Despliegue en Vercel

## Estructura

```
index.html          página principal
css/styles.css      estilos
js/app.js           lógica de la tienda
js/config.js        URL y clave pública de Supabase
supabase/schema.sql tablas, políticas RLS y datos iniciales
```

## Ejecutar en local

1. Crea un proyecto en Supabase y ejecuta `supabase/schema.sql` en el editor SQL.
2. Copia la URL y la clave pública del proyecto en `js/config.js`.
3. Abre `index.html` con un servidor estático, por ejemplo `npx serve .`.

## Autor

Nicolás Rivera Palacios
