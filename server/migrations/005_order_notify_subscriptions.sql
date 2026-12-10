-- Each accepted one-time WeChat subscription grants one "new order" message to that member.
create table if not exists household_notify_subscriptions (
  household_id uuid not null references households(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  credits integer not null default 0 check (credits between 0 and 50),
  updated_at timestamptz not null default now(),
  primary key (household_id, user_id)
);
