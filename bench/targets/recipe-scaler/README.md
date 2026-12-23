# recipe-scaler

Scale recipes and convert kitchen units (`recipe.py`, Python 3, standard library only).

Spec:
- Units: volume `tsp` (5 ml), `tbsp` (15 ml), `cup` (240 ml), `ml`, `l`; weight `g`, `kg`, `oz` (28.35 g), `lb` (16 oz).
- `parse_quantity("1 1/2")` returns the exact value as a `Fraction` (mixed numbers, fractions and decimals; invalid text raises `ValueError`).
- `parse_line("1 1/2 cup flour")` returns `{qty, unit, name}`. A word after the quantity is a unit only when it is a known unit followed by a name; otherwise `unit` is `None` and the word belongs to the name (`2 eggs`).
- `convert(qty, from_unit, to_unit)` converts within volume or within weight; mixing the two raises `ValueError`.
- `scale_recipe(recipe, servings)` multiplies every quantity by the exact ratio `servings / recipe["servings"]` (no rounding of the factor). It returns a new recipe holding only `servings` and `ingredients` (any other keys, such as a title, are dropped) and never changes the input. Non-positive servings raise `ValueError`.
- `format_quantity` shows a value to the nearest eighth as a whole number, a fraction, or a mixed number (`1 1/2`, `3/8`, `2`). Ties between two eighths round to the even eighth (Python `round`), so 1/16 is `a pinch` and 3/16 is `1/4`. A value that rounds to nothing shows `a pinch`.
- `render` prints metric amounts of 1000 or more in the larger unit (`ml` to `l`, `g` to `kg`).
