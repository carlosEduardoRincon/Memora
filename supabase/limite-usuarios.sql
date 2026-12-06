-- Memora: limita o projeto a 2 usuários.
-- Rode uma vez no SQL Editor do Supabase. É idempotente.
-- Para mudar o limite, altere o número 2 abaixo e rode de novo.

create or replace function public.memora_limite_usuarios()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select count(*) from auth.users) >= 2 then
    raise exception 'Limite de usuários atingido';
  end if;
  return new;
end;
$$;

drop trigger if exists memora_limite_usuarios on auth.users;
create trigger memora_limite_usuarios
  before insert on auth.users
  for each row execute function public.memora_limite_usuarios();
