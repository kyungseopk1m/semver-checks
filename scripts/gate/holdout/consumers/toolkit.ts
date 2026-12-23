import { configureStore, createSlice, type PayloadAction } from '@reduxjs/toolkit';
const slice = createSlice({ name: 'counter', initialState: { count: 0 },
  reducers: { add(state, action: PayloadAction<number>) { state.count += action.payload; } } });
const store = configureStore({ reducer: slice.reducer });
store.dispatch(slice.actions.add(2));
export const total: number = store.getState().count;
