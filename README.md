# Daily Nutrition Tracker v2

This is version 2 of a calorie tracking app I made previously. I remade it using TypeScript and [Mantine](https://mantine.dev).

## Website sync

When connected (History & averages → Website sync), the app syncs both ways with the
[calorietracker website](https://github.com/urmamge/calorietracker): food logged or deleted on the website shows up
here, and the other way round. It syncs on start-up, after every change, when you switch back to the window and every
two minutes. Saved foods (My foods) sync too once the `custom_foods` table exists; see `supabase/custom_foods.sql` in the
website repo.
