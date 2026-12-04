import { runReality } from '../src/runtime.mjs';

export async function verifySequenceConcatClone() {
  const { state } = await runReality(`reality SequenceConcatProbe {
    facet left : Sequence = sequence_append(empty_sequence(),
      sequence_append(empty_sequence(), facet_ast("x", "Number", "Number", "01", make_span(0, 1, 1, 1))))
    facet right : Sequence = sequence_append(empty_sequence(),
      facet_ast("x", "Number", "Number", "001", make_span(0, 1, 1, 1)))
    facet joined : Sequence = sequence_concat(left, right)
    facet count : Number = length(joined)
    facet left_text : Text = ast_literal_text(sequence_get(sequence_get(joined, 0), 0))
    facet right_text : Text = ast_literal_text(sequence_get(joined, 1))
  }`);
  return state.count === 2 && state.left_text === '01' && state.right_text === '001';
}
