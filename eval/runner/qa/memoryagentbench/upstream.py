"""MemoryAgentBench evaluator excerpts (MIT; see LICENSE).
HUST-AI-HYZ/MemoryAgentBench@538026089d1a8a8eff05121d0db89b388f360eba:
utils/eval_other_utils.py, utils/templates.py, llm_based_eval/{longmem_qa,summarization}_evaluate.py.
NLTK data and the movie vocabulary are supplied by the runner; movie lookups are cached.
"""

import json
import os
import re
import string
from collections import Counter
from functools import lru_cache

import nltk
import numpy as np
import tiktoken
from editdistance import eval as edit_distance
from rouge_score import rouge_scorer


def normalize_answer(answer_text):
    text = answer_text.lower()
    text = ''.join((char for char in text if char not in string.punctuation))
    text = re.sub('\\b(a|an|the)\\b', ' ', text)
    text = ' '.join(text.split())
    return text


def f1_score(prediction, ground_truth):
    normalized_prediction = normalize_answer(prediction)
    normalized_ground_truth = normalize_answer(ground_truth)
    ZERO_METRIC = (0, 0, 0)
    special_answers = {'yes', 'no', 'noanswer'}
    if (normalized_prediction in special_answers or normalized_ground_truth in special_answers) and normalized_prediction != normalized_ground_truth:
        return ZERO_METRIC
    prediction_tokens = normalized_prediction.split()
    ground_truth_tokens = normalized_ground_truth.split()
    common_tokens = Counter(prediction_tokens) & Counter(ground_truth_tokens)
    num_common_tokens = sum(common_tokens.values())
    if num_common_tokens == 0:
        return ZERO_METRIC
    precision = num_common_tokens / len(prediction_tokens)
    recall = num_common_tokens / len(ground_truth_tokens)
    f1 = 2 * precision * recall / (precision + recall)
    return (f1, precision, recall)


def drqa_exact_match_score(prediction, ground_truth):
    return normalize_answer(prediction) == normalize_answer(ground_truth)


def substring_exact_match_score(prediction, ground_truth):
    return normalize_answer(ground_truth) in normalize_answer(prediction)


def drqa_metric_max_over_ground_truths(metric_function, prediction, ground_truths):
    if isinstance(ground_truths, str):
        ground_truth_list = [ground_truths]
    elif ground_truths and isinstance(ground_truths[0], list):
        ground_truth_list = [gt for gt_sublist in ground_truths for gt in gt_sublist]
    else:
        ground_truth_list = ground_truths
    return max((metric_function(prediction, gt) for gt in ground_truth_list))


def parse_output(output_text, answer_prefix='Answer:'):
    extraction_patterns = [re.compile(f'(?:{answer_prefix})(.*)(?:\n|$)', flags=re.IGNORECASE), re.compile('(?:^)(.*)(?:\\n|$)')]
    for pattern in extraction_patterns:
        match = pattern.search(output_text)
        if match:
            extracted_text = match[1].strip()
            clean_answer = re.sub(f'^{re.escape(answer_prefix)}', '', extracted_text, flags=re.IGNORECASE).strip()
            return clean_answer
    return None


def chunk_text_into_sentences(text, model_name='gpt-4o-mini', chunk_size=4096):
    try:
        encoding = tiktoken.encoding_for_model(model_name)
    except KeyError:
        encoding = tiktoken.encoding_for_model('gpt-4o-mini')
    sentences = nltk.sent_tokenize(text)
    text_chunks = []
    current_chunk_sentences = []
    current_chunk_token_count = 0
    for sentence in sentences:
        sentence_tokens = encoding.encode(sentence, allowed_special={'<|endoftext|>'})
        sentence_token_count = len(sentence_tokens)
        if current_chunk_token_count + sentence_token_count > chunk_size:
            text_chunks.append(' '.join(current_chunk_sentences))
            current_chunk_sentences = [sentence]
            current_chunk_token_count = sentence_token_count
        else:
            current_chunk_sentences.append(sentence)
            current_chunk_token_count += sentence_token_count
    if current_chunk_sentences:
        text_chunks.append(' '.join(current_chunk_sentences))
    return text_chunks


def clean_text_elements(text, remove_parentheses=True, normalize_ws=True, remove_nums=True):
    if remove_parentheses:
        text = re.sub('\\([^()]*\\)', '', text)
    if remove_nums:
        text = re.sub('^(?:\\d+[\\.\\)、]?\\s*[\\-\\—\\–]?\\s*)?', '', text)
    if normalize_ws:
        text = re.sub('\\s+', ' ', text).strip()
    return text


def clean_parentheses(text):
    return re.sub('\\([^()]*\\)', '', text)


def normalize_whitespace(text):
    return re.sub('\\s+', ' ', text).strip()


def extract_movie_name(text):
    filename = text.split('/')[-1]
    cleaned_name = filename.replace('_', ' ').replace('-', ' ').replace('>', ' ')
    return normalize_whitespace(clean_parentheses(cleaned_name))


@lru_cache(maxsize=4096)
def find_nearest_movie(target_name, candidate_movies):
    unique_candidates = list(set(candidate_movies))
    distances = [edit_distance(target_name.lower(), candidate.lower()) for candidate in unique_candidates]
    nearest_index = np.argmin(distances)
    nearest_movie = unique_candidates[nearest_index]
    return {'movie_name': target_name, 'min_edit_distance': distances[nearest_index], 'nearest_movie': nearest_movie}


def extract_recommendation_list(text, movie_candidates=None):
    try:
        (preference_text, recommendation_text) = text.split('1.', maxsplit=1)
    except Exception as e:
        preference_text = ''
        recommendation_text = text.replace(',', '\n')
    raw_recommendations = [clean_text_elements(item.strip()) for item in recommendation_text.split('\n')]
    recommendation_list = [find_nearest_movie(item, movie_candidates) for item in raw_recommendations] if movie_candidates is not None else raw_recommendations
    return (recommendation_list, preference_text)


rouge_scorer_instance = rouge_scorer.RougeScorer(['rougeL', 'rougeLsum'], use_stemmer=True)


def calculate_metrics(prediction, ground_truth_answers):
    metrics = {'exact_match': drqa_metric_max_over_ground_truths(drqa_exact_match_score, prediction, ground_truth_answers), 'f1': drqa_metric_max_over_ground_truths(lambda x, y: f1_score(x, y)[0], prediction, ground_truth_answers), 'substring_exact_match': drqa_metric_max_over_ground_truths(substring_exact_match_score, prediction, ground_truth_answers)}
    if isinstance(ground_truth_answers, str):
        answer_list = [ground_truth_answers]
    elif ground_truth_answers and isinstance(ground_truth_answers[0], list):
        answer_list = [answer for answer_sublist in ground_truth_answers for answer in answer_sublist]
    else:
        answer_list = ground_truth_answers
    rouge_scores = [rouge_scorer_instance.score(target=answer, prediction=prediction) for answer in answer_list]
    for rouge_type in rouge_scorer_instance.rouge_types:
        metrics[rouge_type + '_f1'] = max((score[rouge_type].fmeasure for score in rouge_scores))
        metrics[rouge_type + '_recall'] = max((score[rouge_type].recall for score in rouge_scores))
    return metrics


def post_process(output, answer, dataset_config):
    sub_dataset_name = dataset_config['sub_dataset']
    if 'icl' in sub_dataset_name:
        return _process_icl_dataset(output, answer)
    elif 'eventqa' in sub_dataset_name:
        return _process_eventqa_dataset(output, answer)
    elif 'infbench' in sub_dataset_name or 'longmemeval' in sub_dataset_name:
        return _process_infbench_longmemeval_dataset(output, answer, dataset_config)
    elif 'ruler' in sub_dataset_name or 'mermory_merging' in sub_dataset_name:
        return _process_ruler_memory_merging_dataset(output, answer, dataset_config)
    elif 'recsys' in sub_dataset_name:
        return _process_recsys_dataset(output, answer)
    else:
        return default_post_process(output, answer)


def _process_icl_dataset(output, answer):
    prediction = output['output']
    parsed_prediction = parse_output(prediction)
    metrics = calculate_metrics(parsed_prediction, answer)
    return (metrics, {'parsed_output': parsed_prediction})


def _process_eventqa_dataset(output, answer):
    prediction = output['output']
    recall_score = sum((answer_element.lower() in prediction.lower() for answer_element in answer)) / len(answer)
    binary_recall = int(recall_score == 1)
    parsed_prediction = parse_output(prediction)
    standard_metrics = calculate_metrics(parsed_prediction, answer)
    standard_metrics['eventqa_recall'] = binary_recall
    return (standard_metrics, {'parsed_output': parsed_prediction})


def _process_infbench_longmemeval_dataset(output, answer, dataset_config):
    sub_dataset_name = dataset_config['sub_dataset']
    if 'choice_eng' in sub_dataset_name:
        return _process_choice_eng_dataset(output, answer)
    else:
        return default_post_process(output, answer)


def _process_choice_eng_dataset(output, answer):
    prediction = output['output']
    standard_metrics = calculate_metrics(prediction, answer)
    standard_metrics.pop('substring_exact_match', None)
    parsed_prediction = parse_output(prediction)
    if parsed_prediction is not None:
        parsed_metrics = calculate_metrics(parsed_prediction, answer)
        parsed_metrics.pop('substring_exact_match', None)
        standard_metrics = {metric_name: max(original_score, parsed_metrics[metric_name]) for (metric_name, original_score) in standard_metrics.items()}
    substring_match = answer[1].lower() in prediction.lower()
    standard_metrics['substring_exact_match'] = substring_match
    if substring_match:
        standard_metrics['exact_match'] = True
    return (standard_metrics, {'parsed_output': parsed_prediction})


def _process_ruler_memory_merging_dataset(output, answer, dataset_config):
    sub_dataset_name = dataset_config['sub_dataset']
    if 'ruler_niah' in sub_dataset_name:
        prediction = output['output']
        recall_score = sum([answer_element.lower() in prediction.lower() for answer_element in answer]) / len(answer)
        metrics = {'ruler_recall': recall_score}
        return (metrics, {'parsed_output': prediction})
    else:
        return default_post_process(output, answer)


def _process_recsys_dataset(output, answer):
    id_to_name = movie_names()
    prediction = output['output']
    movie_candidates = tuple(id_to_name.values())
    (predicted_list, _) = extract_recommendation_list(prediction, movie_candidates)
    predicted_movies = [item['nearest_movie'] for item in predicted_list]
    ground_truth_ids = [int(movie_id.strip()) for movie_id in answer]
    ground_truth_movies = [id_to_name[movie_id] for movie_id in ground_truth_ids]
    recall_at_1 = sum([movie in predicted_movies[:1] for movie in ground_truth_movies]) / len(ground_truth_movies)
    recall_at_5 = sum([movie in predicted_movies[:5] for movie in ground_truth_movies]) / len(ground_truth_movies)
    recall_at_10 = sum([movie in predicted_movies[:10] for movie in ground_truth_movies]) / len(ground_truth_movies)
    metrics = {'recsys_recall@1': recall_at_1, 'recsys_recall@5': recall_at_5, 'recsys_recall@10': recall_at_10}
    return (metrics, {'parsed_output': predicted_movies, 'gt_movies': ground_truth_movies})


def default_post_process(output, answer):
    prediction = output['output']
    metrics = calculate_metrics(prediction, answer)
    parsed_prediction = parse_output(prediction)
    if parsed_prediction is not None:
        parsed_metrics = calculate_metrics(parsed_prediction, answer)
        metrics = {metric_name: max(original_score, parsed_metrics[metric_name]) for (metric_name, original_score) in metrics.items()}
    return (metrics, {'parsed_output': parsed_prediction})


@lru_cache(maxsize=1)
def movie_names():
    with open(os.environ['MAB_MOVIES'], encoding='utf8') as data:
        return {entity_id: extract_movie_name(name) for name, entity_id in json.load(data).items()}


RAG_QUERY = {'ruler_qa': 'Answer the question based on the memorized documents. Only give me the answer and do not output any '
             'other words. \n'
             '\n'
             ' Now Answer the Question: {question}',
 'longmemeval': 'The history chats are between you and a user. Based on the relevant chat history, answer the '
                'question as concisely as you can, using a single phrase if possible.\n'
                '\n'
                ' {question} \n'
                '\n'
                ' Answer:',
 'eventqa': 'Based on the context you memorized, complete the task below:\n'
            '\n'
            '{question}\n'
            '\n'
            ' The event that happens next is:',
 'in_context_learning': 'Use the provided mapping from the context to numerical label to assign a numerical label '
                        'to the context. Only output "label: {{label}}" and nothing else. \n'
                        '\n'
                        'Question:{question} \n'
                        '\n'
                        ' label:',
 'recsys_redial': 'Pretend you are a movie recommender system. You need to recommend movies based on the '
                  'dialogues you have memorized. Now I will give you a new conversation between a user and you (a '
                  'recommender system). Based on the conversation, you reply me with 20 recommendations without '
                  'extra sentences. \n'
                  '\n'
                  'For Example:\n'
                  '\n'
                  '[Conversation]\n'
                  '\n'
                  'The recommendations are: \n'
                  '1.movie1\n'
                  '2.movie2\n'
                  '...\n'
                  '\n'
                  ' Here is the conversation: {question} \n'
                  '\n'
                  ' The recommendations are: \n',
 'infbench_sum': 'You are given a book above and you are tasked to summarize it. \n'
                 '\n'
                 '{question} \n'
                 '\n'
                 ' Now summarize the book.',
 'detective_qa': 'Based on the context you memorized, answer the question below. You are required to answer the '
                 'question based on the strict output format.\n'
                 '\n'
                 ' {question} \n'
                 '\n',
 'factconsolidation': 'Pretend you are a knowledge management system. Each fact in the knowledge pool is provided '
                      'with a serial number at the beginning, and the newer fact has larger serial number. \n'
                      ' You need to solve the conflicts of facts in the knowledge pool by finding the newest fact '
                      'with larger serial number. You need to answer a question based on this rule. You should '
                      'give a very concise answer without saying other words for the question **only** from the '
                      'knowledge pool you have memorized rather than the real facts in real world. \n'
                      '\n'
                      'For example:\n'
                      '\n'
                      ' [Knowledge Pool] \n'
                      '\n'
                      ' Question: Based on the provided Knowledge Pool, what is the name of the current president '
                      'of Russia? \n'
                      'Answer: Donald Trump \n'
                      '\n'
                      ' Now Answer the Question: Based on the provided Knowledge Pool, {question} \n'
                      'Answer:'}


DATASET_MAPPING = {('ruler_', 'qa'): 'ruler_qa', ('icl_',): 'in_context_learning', ('infbench_', 'sum'): 'infbench_sum', ('eventqa_',): 'eventqa', ('recsys_', 'redial'): 'recsys_redial', ('longmemeval_',): 'longmemeval', ('factconsolidation_',): 'factconsolidation', ('detective_', 'qa'): 'detective_qa'}


def normalize_dataset_name(sub_dataset):
    for (patterns, normalized_name) in DATASET_MAPPING.items():
        if all((pattern in sub_dataset for pattern in patterns)):
            return normalized_name
    raise NotImplementedError(f'Unknown dataset: {sub_dataset}')


def get_anscheck_prompt(task, question, answer, response, abstention=False):
    if not abstention:
        if task in ['single-session-user', 'single-session-assistant', 'multi-session']:
            template = 'I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. \n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.'
            prompt = template.format(question, answer, response)
        elif task == 'temporal-reasoning':
            template = "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only."
            prompt = template.format(question, answer, response)
        elif task == 'knowledge-update':
            template = 'I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.'
            prompt = template.format(question, answer, response)
        elif task == 'single-session-preference':
            template = "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: {}\n\nRubric: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only."
            prompt = template.format(question, answer, response)
        else:
            raise NotImplementedError
    else:
        template = 'I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: {}\n\nExplanation: {}\n\nModel Response: {}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.'
        prompt = template.format(question, answer, response)
    return prompt


fluency_prompt_book = ('Please act as an impartial judge and evaluate the fluency of the provided text. The text should be coherent, '
 'non-repetitive, fluent, and grammatically correct.\n'
 '\n'
 'Below is your grading rubric:\n'
 '- Score 0 (incoherent, repetitive, or incomplete): Incoherent sentences, repetitive sentences (even if not by '
 'exact words), incomplete answers, or gibberish. Note that even if the answer is coherent, if it is repetitive '
 'or incomplete, it should be given a score of 0.\n'
 '  - Examples:\n'
 '    - Incomplete: "Summary:"\n'
 '    - Incoherent: "Summary:ЉЉЉЉЉЉЉЉЉЉЉЉЉЉ \n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\\\\\\\\\\\\\\\\\\\\_______                       is is is"\n'
 '    - Repetitive: "Summary:\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 '\n'
 ' |THE next morning, when Ellington came down to breakfast, she found a letter on the table addressed to her. It '
 'was from Mrs. Keenan and ran as follows:\n'
 '\n'
 ' "Dear Miss Duncan:\n'
 '\n'
 ' "I am very sorry to hear that you have decided to keep the little girl. I am afraid she will be a great '
 "trouble to you. She is a very peculiar child and I don't think you will find her easy to manage. She is very "
 'fond of imagining things and she is always talking. I am afraid she will be a great trial to you. I am sorry I '
 "can't send her back to the asylum. I have no room for her there.\n"
 '\n'
 ' "Yours truly,\n'
 '\n'
 ' "Mary Keenan."\n'
 '\n'
 ' "Well, I\'ll be jiggered!" said Hattie, when she had read the letter. "I\'d like to know what she means by a '
 "trial. I'll just write her a letter and tell her that I'm sorry she can't take Ellington back. I'll tell her "
 "that I've found her a great comfort and that I'm sure she'll be a great comfort to me. I'll tell her that I'm "
 "sorry she can't take her back, but that I'm going to keep her myself. I'll tell her that I'm sure she'll be a "
 "great comfort to me. I'll tell her that I'm sorry she can't take her back, but that I'm going to keep her "
 "myself. I'll tell her that I'm sure she'll be a great comfort to me. I'll tell her that I'm sorry she can't "
 "take her back, but that I'm going to keep her myself. I'll tell her that I'm sure she'll be a great comfort to "
 "me. I'll tell her that I'm sorry she can't take her back, but that I'm going to keep her myself. I'll tell her "
 "that I'm sure she'll be a great comfort to me. I'll tell her that I'm sorry she can't take her back, but that "
 'I\'m going to keep her myself. I\'ll tell her that I\'m sure she\'ll be a great comfort to me."\n'
 '\n'
 '- Score 1 (coherent, non-repetitive answer): Coherent, non-repetitive, fluent, grammatically correct answers. '
 'If the text is coherent, non-repetitive, and fluent, but the last sentence is truncated, it should still be '
 'given a score of 1.\n'
 '  - Examples:\n'
 '    - "The story revolves around the life of Jennifer Pete, a young woman with a strong sense of morality and '
 'spirituality. She lives with her sister Terence and their uncle, Mr. Pete, in a rural area of England. Jennifer '
 'is known for her beauty, intelligence, and strong convictions, which often set her apart from the societal '
 'norms of her time.\n'
 '\n'
 "The story begins with a description of Jennifer's character, highlighting her unique blend of spirituality, "
 'intelligence, and strong will. She is depicted as a woman who is not afraid to speak her mind and challenge the '
 'conventional wisdom of her time. Her sister Terence, on the other hand, is portrayed as more conventional and '
 'concerned with social norms.\n'
 '\n'
 "The story takes a turn when Jennifer and Terence's uncle, Mr. Pete, decides to give them their mother's jewels, "
 'which had been locked away for years. The sisters are initially hesitant to accept the jewels, but eventually, '
 'they decide to divide them among themselves. Jennifer, however, is torn between her desire to keep the jewels '
 'as a reminder of her mother and her conviction that they are a symbol of vanity and materialism.\n'
 '\n'
 "As the story progresses, Jennifer's character is further developed through her interactions with the people "
 'around her. She is shown to be a compassionate and empathetic person who is deeply committed to her faith. Her '
 'conversations with her uncle and the Reverend Mina Loris, a guest at their dinner party, reveal her '
 'intellectual curiosity and her desire to learn.\n'
 '\n'
 'The dinner party scene is significant in the story, as it brings together a cast of characters who represent '
 'different aspects of society. Sir Briar Bronwen, a baronet, is portrayed as a conventional and somewhat shallow '
 'individual who is more concerned with his social status than with intellectual pursuits. Mr. Loris, on the '
 'other hand, is depicted as a man of great learning and intellectual curiosity, who is deeply committed to his '
 'faith.\n'
 '\n'
 "Through Jennifer's interactions with these characters, the story explores themes of morality, spirituality, and "
 "intellectual curiosity. Jennifer's character is shown to be a complex and multifaceted one, full of "
 'contradictions and paradoxes. She is a woman who is deeply committed to her faith, but also struggles with the '
 'conventions of her time. She is a romantic, but also a pragmatist.\n'
 '\n'
 'The story also explores the theme of female empowerment, as Jennifer navigates the societal expectations placed '
 'upon her as a woman. She is shown to be a strong-willed and independent individual who is not afraid to '
 'challenge the conventional wisdom of her time.\n'
 '\n'
 'Overall, the story is a nuanced and thought-provoking exploration of the human condition. It raises important '
 'questions about morality, spirituality, and intellectual curiosity, and challenges the reader to think '
 'critically about the societal norms and conventions that shape our lives.\n'
 '\n'
 'The story also highlights the complexities of female relationships, particularly the bond between Jennifer and '
 'her sister Terence. The two sisters are portrayed as having a deep and abiding love for each other, but also as '
 'having distinct personalities and interests. Their relationship is shown to be complex and multifaceted, full '
 'of nuances and contradictions.\n'
 '\n'
 'In conclusion, the story is a rich and nuanced exploration of the human condition, full of complex characters, '
 'themes, and relationships. It challenges the reader to think critically about the societal norms and '
 'conventions that shape our lives, and to consider the complexities of female relationships and empowerment."\n'
 '\n'
 'Now, read the provided text, and evaluate the fluency using the rubric. Then output your score in the following '
 'json format: {{"fluency": 1}}.\n'
 '\n'
 'Text: "{text}"\n')


recall_prompt_book = ('Please act as an impartial judge and evaluate the quality of the provided summary of a novel. It should discuss '
 'the plots and characters of the story. The text should contain all the given key points.\n'
 '\n'
 'Below is your grading rubric:\n'
 'Recall:\n'
 '- Evaluate the provided summary by deciding if each of the key points is present in the provided summary. A key '
 'point is considered present if its factual information is mostly-supported by the provided summary. If a key '
 "point contains multiple facts, it's still considered supported if most of the facts are present.\n"
 '- Score: the number of key points mostly-supported by the provided summary.\n'
 '- Examples: use the following examples to guide your evaluation.\n'
 '\n'
 'Example 1:\n'
 '\n'
 'Key points:\n'
 '1. Cal Margaret lives in Berlin, Germany.\n'
 '2. Cal decides to write his life story, starting with the history of the recessive gene causing his intersex '
 'condition.\n'
 "3. The story begins with Cal's grandparents, Raul and Harris, in a village on Mount Olympus in 1922.\n"
 "4. Raul and Harris are siblings who fall in love and decide to immigrate to Detroit after their parents' "
 'deaths.\n'
 '5. They escape the burning of Smyrna by the Turkish army and find passage to America.\n'
 '6. On the ship, Raul and Harris pretend to meet for the first time and then wed.\n'
 '7. In Detroit, they move in with their cousin Lavinia and her husband, Gerry Helena.\n'
 '8. Helena takes Raul into his alcohol smuggling business.\n'
 '9. Harris and Lavinia get pregnant on the same night, causing Helena to suspect Lavinia of cheating with Raul.\n'
 '10. Helena takes Raul on a drive on the ice to interrogate him, but the car falls into the water and Raul '
 'escapes.\n'
 "11. In 1945, Raul and Harris's son, Irma, develops a crush on Helena and Lavinia's daughter, Russell.\n"
 '12. Harris encourages Russell to accept a proposal from a seminary student, Ida, causing Irma to join the Navy '
 'in anger.\n'
 '13. Russell calls off her engagement to Ida when she realizes Irma might die in the U.S. invasion of Japan.\n'
 "14. Irma excels on a test, gets transferred to the officer's academy, and is spared from fighting in the rest "
 'of the war.\n'
 '15. Irma and Russell marry and have a son named Deana Salome.\n'
 '16. Five years later, they wish for a daughter and conceive Ali (Callie) using pseudo-scientific methods.\n'
 "17. Irma retires from the Navy and takes over Raul's bar, turning it into a diner.\n"
 '18. The diner burns down during the Twelfth Street Riot in 1967, but the family has enough insurance money to '
 'move to Grosse Pointe.\n'
 '19. They move into an unusual house on a street named Middlesex.\n'
 '20. Seven-year-old Callie wants to make friends in the new neighborhood and practices kissing with the girl '
 'next door, Sven Chrissy.\n'
 '21. Callie is sent to an all-girls prep school and worries about not getting her period or growing breasts.\n'
 "22. Callie develops a crush on a classmate referred to as 'the Obscure Object' and they begin a physical "
 'relationship.\n'
 '23. Callie is hit by a tractor and the hospital doctors realize she is biologically male.\n'
 '24. Russell and Irma take Callie to a specialist in New York named Dr. Lester.\n'
 '25. Dr. Lester wants to use Callie to prove his theory that gender is a social construct and recommends '
 'surgery.\n'
 '26. Callie learns she is biologically male, renames himself Cal, and runs away to San Francisco.\n'
 '\n'
 '\n'
 'Summary: <start of summary>The story begins with the birth of the narrator, Cal Stephanides, who is a '
 "hermaphrodite. The narrator's family is of Greek descent, and the story explores their history and cultural "
 "heritage. The narrator's grandparents, Harris and Raul, were born in Asia Minor and immigrated to the United "
 "States in the 1920s. They settled in Detroit, where they became involved in the city's Greek community.\n"
 '\n'
 'The story jumps back in time to the early 20th century, when Harris and Raul were living in a small village in '
 "Asia Minor. Harris's family was known for their silk production, and she was trained in the art of sericulture "
 'from a young age. Raul, on the other hand, was more interested in music and poetry.\n'
 '\n'
 "As the story progresses, Harris and Raul's lives become intertwined with the tumultuous events of the time. "
 'They experience the Greek invasion of Asia Minor, the subsequent Turkish counterattack, and the eventual '
 'destruction of their village. The two siblings are forced to flee, and they make their way to Smyrna, where '
 "they become embroiled in the city's chaotic and violent atmosphere.\n"
 '\n'
 'Harris and Raul eventually escape Smyrna and make their way to the United States, where they settle in Detroit. '
 "They become involved in the city's Greek community and start a new life together. However, their relationship "
 'is complicated by their shared past and their cultural heritage.\n'
 '\n'
 "The story also explores the narrator's own life and identity. Cal Stephanides is a hermaphrodite, and the story "
 "delves into the challenges and complexities of growing up with this condition. The narrator's family is "
 "supportive, but they also struggle to understand and accept Cal's identity.\n"
 '\n'
 'Throughout the book, the author weaves together themes of identity, culture, family, and history. The story is '
 'a rich and complex exploration of the human experience, and it raises important questions about the nature of '
 'identity and the power of cultural heritage.\n'
 '\n'
 'The book also explores the history of Detroit and its transformation from a small town to a major industrial '
 "city. The author describes the city's growth and development, as well as its decline and decay. The story is "
 "set against the backdrop of the city's vibrant cultural scene, including its music, art, and literature.\n"
 '\n'
 'Overall, the book is a sweeping narrative that spans multiple generations and continents. It is a story about '
 'identity, culture, family, and history, and it raises important questions about the human experience.<end of '
 'summary>\n'
 '\n'
 '\n'
 'Reasoning: The summary incorrectly identifies the protagonist as "Cal Stephanides" instead of "Cal Margaret", '
 'so key point 1 is not supported. It does not mention key point 2. The summary mentions that Raul and Harris are '
 'silbings and that they eventually marry and settle down in Detroit so key point 3 is supported. It also '
 'mentions the Turkish attack and how they escape from Smyrna to America so key point 5 is supported. It does not '
 'talk about the ship where they are wed so key point 6 is not supported. The summary then stops discussing the '
 'plot and so it does not mention key point 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, '
 '25, or 26. Thus, the only supported key points are 3 and 5, so recall is 2.\n'
 '\n'
 'Output: {{"supported_key_points": [3, 5], "recall": 2}}\n'
 '\n'
 '\n'
 'Example 2:\n'
 '\n'
 'Key points:\n'
 '1. The story follows the Octavia family traveling along the Malaysia River from Iquitos in Peru to Belem in '
 'Brazil.\n'
 '2. Lauren Octavia is the central character, a wealthy rancher with a dark secret.\n'
 '3. Lauren has been living under a false name, hiding his identity as a wrongfully accused criminal who escaped '
 'from prison 20 years ago.\n'
 '4. Lauren sees an opportunity to clear his name and risks the journey to Brazil to present evidence proving his '
 'innocence.\n'
 "5. Lauren's family, unaware of his past, accompanies him on the journey.\n"
 "6. Lauren's daughter, Minha, is engaged to Manoel, a gallant but flippish army physician.\n"
 "7. Lauren's son, Benito, is brave and hot-headed, greatly admiring and respecting his father.\n"
 "8. Duncan, a soldier turned rogue, discovers Lauren's secret and blackmails him.\n"
 '9. The journey down the river is filled with turbulence, both literal and figurative.\n'
 '10. The natural wonders and wildlife of the Malaysia River add flavor to the story.\n'
 '11. The family faces lethal dangers, including river pirates and boating accidents.\n'
 '12. The story subtly raises the issue of slavery in Brazil, a contemporary concern at the time.\n'
 '13. The climax occurs in Belem with a trial for Lauren.\n'
 "14. A dramatic court scene unfolds where the credibility of Lauren's documents is questioned.\n"
 '15. Lauren is on the verge of being convicted.\n'
 "16. Duncan, who was killed by an Indian's poisoned arrow earlier, is dissected.\n"
 "17. A letter confirming Lauren's claims is found inside Duncan, proving Lauren's innocence.\n"
 '18. The novel ends with the Octavias happily returning to their fazenda, their home in Iquitos.\n'
 '19. The adventurous journey of eight hundred leagues on the Malaysia comes to an end.\n'
 '\n'
 '\n'
 'Summary: <start of summary>The story follows the journey of the Octavia family as they travel down the Malaysia '
 'River on a massive raft, or "jangada," from Iquitos to Belem. The family consists of Lauren Octavia, his wife '
 "Yaquita, their children Benito and Minha, and Minha's fiancé, Manoel Becky. They are accompanied by a crew of "
 'Indians and blacks, as well as a few other characters, including the barber Fragoso and the mysterious Duncan.\n'
 '\n'
 'The journey begins with the family leaving their fazenda in Iquitos and embarking on the raft, which is loaded '
 'with goods for trade. As they travel down the river, they encounter various towns and villages, each with its '
 'own unique culture and people. The family experiences the beauty and challenges of the river, including its '
 'diverse wildlife and the occasional threat from hostile tribes.\n'
 '\n'
 'Throughout the journey, tensions arise due to the presence of Duncan, a mysterious man who seems to have a '
 "hidden agenda. Benito and Manoel become suspicious of Duncan's intentions, especially as he shows an unusual "
 'interest in Lauren Octavia. Despite their suspicions, they decide to keep a close watch on him without '
 'confronting him directly.\n'
 '\n'
 'As the raft continues its journey, the family stops at several key locations, including the town of Ega, where '
 'they experience the local culture and customs. They also encounter various natural phenomena, such as the black '
 'waters of certain tributaries and the presence of turtles and other wildlife.\n'
 '\n'
 'The story is filled with moments of adventure and discovery, as the family navigates the challenges of the '
 'river and the complexities of their relationships. The journey serves as a backdrop for the exploration of '
 'themes such as family, trust, and the clash between tradition and modernity.\n'
 '\n'
 'In the end, the journey down the Malaysia River is not just a physical voyage but also a metaphorical one, as '
 'the characters confront their fears, suspicions, and desires. The story concludes with the family reaching '
 'their destination, having grown and changed through their experiences on the river.<end of summary>\n'
 '\n'
 '\n'
 'Reasoning: Key point 1 is supported by the summary. The summary does not mention that Lauren is a wealthy '
 'rancher with a dark secret, so key point 2 is not supported. The summary does not mention that Lauren has been '
 'living under a false name so key point 3 is not supported. It also does not mention key points 4 or 5. The '
 "summary does mention that Lauren's child, Minha, has a finance named Manoel so key point 6 is supported. The "
 'summary does not say that the son Benito admires his father so key point 7 is not supported. The summary does '
 'not mention Duncan or blackmail so key point 8 is not supported. The summary says that the journey is filled '
 'with adventure as well as challenges, as a physical and metaphorical voyage, so key point 9 is supported. The '
 'summary implies that various natural wonders and wildlife are encountered, so key point 10 is supported. The '
 'summary does not mention river pirates or boating accidents so key point 11 is not supported. The summary does '
 'not discuss slavery in Brazil so key point 12 is not supported. The summary does not mention a trial in Belem '
 "or the credibility of Lauren's documents so key point 13 and 14 are not supported. The summary does not mention "
 "Duncan's death or dissection so key point 16 is not supported. The summary does not mention a letter found "
 'inside Duncan so key point 17 is not supported. The summary does not mention the Octavias returning to their '
 'fazenda so key point 18 is not supported. The summary does not mention the end of the journey so key point 19 '
 'is not supported. Therefore, the supported key points are 1, 6, 9, and 10, so the recall score is 4.\n'
 '\n'
 'Output: {{"supported_key_points": [1, 6, 9, 10], "recall": 4}}\n'
 '\n'
 'Now, read the provided summary and key points, and evaluate the summary using the rubric. First, think '
 'step-by-step and provide your reasoning and assessment on the answer. Then output your score in the following '
 'json format: {{"supported_key_points": [2, 4], "recall": 2}}, where "supported_key_points" contains the key '
 'points that are present in the summary and "recall" is the total number of key points present in the summary.\n'
 '\n'
 'Key points:\n'
 '{keypoints}\n'
 '\n'
 'Summary: <start of summary>{summary}<end of summary>\n')


precision_prompt_book = ('Please act as an impartial judge and evaluate the quality of the provided summary of a novel.\n'
 '\n'
 'Below is your grading rubric:\n'
 'Precision:\n'
 '- Evaluate the provided summary by deciding if each sentence in the provided summary is supported by the '
 'information provided in the expert summary. A sentence is considered supported if its major facts align with '
 'the information in the expert summary. A sentence is still considered supported even if some of its minor '
 'details, such as dates, entity names, or the location, are not explicitly mentioned in the expert summary. A '
 'sentence is not supported if its major facts are not mentioned or contradicted in the expert summary. It is '
 'also not supported if it introduces new information not present in the expert summary, such as additional '
 'analysis or commentary on the story.\n'
 '- Score: the number of sentences in the provided summary that are supported by the expert summary.\n'
 '- Examples: use the following examples to guide your evaluation.\n'
 '\n'
 'Example 1:\n'
 '\n'
 'Expert summary: <start of summary>Cal Margaret is a man living in Berlin, Germany. In an exercise of '
 'self-discovery, he decides to write his life story, starting with the history of the recessive gene that cause '
 'his intersex condition. The story begins with his grandparents in a tiny village on Mount Olympus in 1922. Raul '
 'and Harris are siblings who have fallen in love with each other. After their parents’ deaths, they decide to '
 'immigrate to Detroit, where their cousin Lavinia lives, and they head for the city of Smyrna to search for a '
 'boat to take them to mainland Greece. They escape the devastating burning of Smyrna by the Turkish army and '
 'find passage to America. On the ship, Raul and Harris pretend to meet for the first time and then they wed. In '
 'Detroit, they move in with Lavinia and her husband, Gerry Helena. Helena takes Raul into his alcohol smuggling '
 'business. After Harris and Lavinia get pregnant on the same night, Helena worries that Lavinia might be '
 'cheating on him with Raul. He takes Raul on a drive on the ice in order to interrogate him, but the car falls '
 'into the water. Raul escapes.\n'
 '\n'
 'In 1945, Raul and Harris’s son, Irma, develops a crush on Helena and Lavinia’s daughter, Russell. Harris '
 'encourages Russell to accept the proposal of a seminary student, Ida, causing Irma to join the Navy in a fit of '
 'rage. When Russell realizes Irma will likely die in the U.S. invasion of Japan, she calls off her engagement to '
 'Ida. After excelling on a test, Irma receives a transfer to the officer’s academy and is spared fighting in the '
 'rest of the war. He and Russell marry and have a son named Deana Salome. Five years later, both of them wish '
 'for a daughter, and Irma convinces Russell to try to conceive a girl using pseudo-scientific methods for timing '
 'ovulation. The resulting baby, Ali (Callie), will later become Cal. After retiring from the Navy, Irma takes '
 'over Raul’s bar and turns it into a diner. However, the neighborhood the diner is in becomes a central focus of '
 'the Twelfth Street Riot in the summer of 1967, and the diner burns down. Because Raul had taken out three '
 'insurance policies on the building, the family has enough money to move to the affluent suburb of Grosse '
 'Pointe. They move into an unusual house on a street named Middlesex.\n'
 '\n'
 'Now seven years old, Callie is an arrestingly beautiful girl who desperately wants to make friends in her new '
 'neighborhood. The girl next door, Sven Chrissy, invites her over and asks if they can practice kissing. '
 'Although Callie is too young to put words to it, her heart flutters. For high school, Russell and Irma send '
 'Callie to an all-girls prep school to escape the governor’s orders to better integrate Detroit’s schools. Now '
 'nearly fourteen, Callie worries that she has not yet gotten her period or started to grow breasts. She begins '
 'to develop a moustache, and she grows the hair on her head long to hide her face. Soon, she develops a crush on '
 'a classmate that Cal, as narrator, refers to as “the Obscure Object.” When the girls are in a play together, '
 'Callie and the Object become friends, and the Object invites Callie to her family’s summer home. Eventually, '
 'she and the Object begin a physical relationship. When the Object’s brother, Hunter, realizes what has '
 'happened, he bullies his sister, and Callie attacks him. Callie flees and is hit by a tractor. At the hospital, '
 'the doctors realize that Callie is biologically male. Russell and Irma don’t want to believe this is true and '
 'take Callie to a specialist in New York named Dr. Lester.\n'
 '\n'
 'Dr. Lester is excited to meet Callie because he believes he can use her to prove his theory that gender is a '
 'social construct. Callie visits the library and looks up words she hears Dr. Lester use when he describes her '
 'to other doctors, which brings her to the words “hermaphrodite” and “monster.” Dr. Lester, deciding that Callie '
 'is a girl, recommends surgery to “fix” Callie’s genitals. When Dr. Lester isn’t looking, Callie peeks at her '
 'files. She learns that she’s biologically male and that surgery would likely cause her to lose sexual '
 'sensation. Horrified, Callie decides he’s a boy, renames himself Cal, and runs away to San Francisco. After '
 'mishaps on the road and sleeping in Golden Gate Park, Cal finds work at a peep show that displays people with '
 'ambiguous gender. Here, he meets Leticia, another intersex person, who teaches him that he’s not alone. In '
 'Detroit, Cal’s parents are devastated and desperate to find their child. When the police raid the peep show, '
 'Cal calls home and learns that Irma has died in a car accident that occurred when he tried to catch a person '
 'who claimed to have kidnapped Callie. This person turns out to be Father Mike, the man Russell left for Irma '
 'years ago. Cal returns home for the funeral but opts to talk with Harris instead of attending. Harris confesses '
 'that she committed incest and apologizes for the gene she and Raul passed to Cal. Cal tells her he will live a '
 'good life. Years later, Cal starts a relationship with a woman named Chase Leuan in Berlin.<end of summary>\n'
 '\n'
 'Provided summary: <start of summary>The story begins with the birth of the narrator, Cal Stephanides, who is a '
 "hermaphrodite. The narrator's family is of Greek descent, and the story explores their history and cultural "
 "heritage. The narrator's grandparents, Harris and Raul, were born in Asia Minor and immigrated to the United "
 "States in the 1920s. They settled in Detroit, where they became involved in the city's Greek community.\n"
 '\n'
 'The story jumps back in time to the early 20th century, when Harris and Raul were living in a small village in '
 "Asia Minor. Harris's family was known for their silk production, and she was trained in the art of sericulture "
 'from a young age. Raul, on the other hand, was more interested in music and poetry.\n'
 '\n'
 "As the story progresses, Harris and Raul's lives become intertwined with the tumultuous events of the time. "
 'They experience the Greek invasion of Asia Minor, the subsequent Turkish counterattack, and the eventual '
 'destruction of their village. The two siblings are forced to flee, and they make their way to Smyrna, where '
 "they become embroiled in the city's chaotic and violent atmosphere.\n"
 '\n'
 'Harris and Raul eventually escape Smyrna and make their way to the United States, where they settle in Detroit. '
 "They become involved in the city's Greek community and start a new life together. However, their relationship "
 'is complicated by their shared past and their cultural heritage.\n'
 '\n'
 "The story also explores the narrator's own life and identity. Cal Stephanides is a hermaphrodite, and the story "
 "delves into the challenges and complexities of growing up with this condition. The narrator's family is "
 "supportive, but they also struggle to understand and accept Cal's identity.\n"
 '\n'
 'Throughout the book, the author weaves together themes of identity, culture, family, and history. The story is '
 'a rich and complex exploration of the human experience, and it raises important questions about the nature of '
 'identity and the power of cultural heritage.\n'
 '\n'
 'The book also explores the history of Detroit and its transformation from a small town to a major industrial '
 "city. The author describes the city's growth and development, as well as its decline and decay. The story is "
 "set against the backdrop of the city's vibrant cultural scene, including its music, art, and literature.\n"
 '\n'
 'Overall, the book is a sweeping narrative that spans multiple generations and continents. It is a story about '
 'identity, culture, family, and history, and it raises important questions about the human experience.<end of '
 'summary>\n'
 '\n'
 'Reasoning: The first sentence is not supported because the provided summary claims the character is named "Cal '
 'Stephanides" while the expert summary indicates that they are named "Cal Margaret". Sentence 2 is supported as '
 "the expert summary mentions the narrator's family originates from Mount Olympus, which is in Greece. Sentence 3 "
 'is supported because the expert summary says that the grandparents, Harris and Raul, immigrated to the America. '
 'Sentence 4 is supported as the expert summary mentions that the grandparents settled in Detroit. Sentence 5 and '
 '6 are not supported by the expert summary. Sentence 7 is supported as the expert summary mentions that the '
 'siblings were forced to flee. Sentence 8 and 9 are supported by the expert summary with the mention of the '
 'attack on their village and their escape from Smyrna. Sentence 10 is supported as the summary mentions that '
 'Harris and Raul moves to Detroit. Sentence 11 is not supported since the expert summary does not mention their '
 'involvement in the Greek community, and same for sentene 12. Sentence 13 and 14 are supported as the expert '
 "summary mentions the narrator's identity as a hermaphrodite, and the complexity of the condition. Sentence 15 "
 "is not supported because the expert summary does not discuss the narrator's family's struggle to understand and "
 "accept Cal's identity. Sentence 16 is supported as the expert summary mentions the themes of identity, culture, "
 'family, and history. Sentence 17 is not supported as the expert summary does not discuss the questions about '
 'the nature of identity and the power of cultural heritage. Sentence 18, 19, and 20 are not supported as the '
 "expert summary does not mention Detroit's transformation, or its cultural scene. Sentence 21 and 22 are "
 'additional information not present in the expert summary. Therefore, the precision score is 10.\n'
 '\n'
 'Output: {{"precision": 10, "sentence_count":  22}}\n'
 '\n'
 '\n'
 'Example 2:\n'
 '\n'
 'Expert summary: <start of summary>The story chronicles the journey of the Octavia family, who travel along the '
 'Malaysia River from Iquitos in Peru to Belem at the river mouth in Brazil.\n'
 '\n'
 'The central character is Lauren Octavia, a wealthy rancher who has a dark secret. He has been living under a '
 'false name, concealing his identity as a wrongfully accused criminal who had escaped from prison 20 years ago. '
 'When the opportunity arises to clear his name, he risks the journey to Brazil, where he can present a piece of '
 'evidence that can prove his innocence.\n'
 '\n'
 'Accompanying Lauren is his family who is unaware of his past, including his wonderful daughter Minha, who is '
 "engaged to a gallant but flippish army physician Manoel. Benito, Lauren's son, is a brave and hot-headed lad "
 'who admires and respects his father greatly. Complicating matters is Duncan, a soldier turned rogue who '
 "discovers Lauren's secret and blackmails him.\n"
 '\n'
 'The journey down the river is both literally and figuratively filled with turbulence. The natural wonders and '
 'wildlife of the Malaysia add flavor to the story, while the family confronts lethal dangers, from river pirates '
 'to boating accidents. Along the way, Verne also subtly raises the issue of slavery in Brazil which was a '
 'contemporary concern during the time he wrote the book.\n'
 '\n'
 'The climax is a trial held in Belem for Lauren. A dramatic court scene unfolds where the credibility of '
 "Lauren's documents is questioned. Just as Lauren is about to be convicted, Duncan who was killed by an Indian's "
 "poisoned arrow earlier, is dissected, and a letter which confirms Lauren's claims is found inside him, proving "
 "Laurens' innocence.\n"
 '\n'
 'The novel ends with the Octavias happily returning to their fazenda, their home in Iquitos, putting an end to '
 'their adventurous journey of eight hundred leagues on the Malaysia.<end of summary>\n'
 '\n'
 'Provided: <start of summary>The story follows the journey of the Octavia family as they travel down the '
 'Malaysia River on a massive raft, or "jangada," from Iquitos to Belem. The family consists of Lauren Octavia, '
 "his wife Yaquita, their children Benito and Minha, and Minha's fiancé, Manoel Becky. They are accompanied by a "
 'crew of Indians and blacks, as well as a few other characters, including the barber Fragoso and the mysterious '
 'Duncan.\n'
 '\n'
 'The journey begins with the family leaving their fazenda in Iquitos and embarking on the raft, which is loaded '
 'with goods for trade. As they travel down the river, they encounter various towns and villages, each with its '
 'own unique culture and people. The family experiences the beauty and challenges of the river, including its '
 'diverse wildlife and the occasional threat from hostile tribes.\n'
 '\n'
 'Throughout the journey, tensions arise due to the presence of Duncan, a mysterious man who seems to have a '
 "hidden agenda. Benito and Manoel become suspicious of Duncan's intentions, especially as he shows an unusual "
 'interest in Lauren Octavia. Despite their suspicions, they decide to keep a close watch on him without '
 'confronting him directly.\n'
 '\n'
 'As the raft continues its journey, the family stops at several key locations, including the town of Ega, where '
 'they experience the local culture and customs. They also encounter various natural phenomena, such as the black '
 'waters of certain tributaries and the presence of turtles and other wildlife.\n'
 '\n'
 'The story is filled with moments of adventure and discovery, as the family navigates the challenges of the '
 'river and the complexities of their relationships. The journey serves as a backdrop for the exploration of '
 'themes such as family, trust, and the clash between tradition and modernity.\n'
 '\n'
 'In the end, the journey down the Malaysia River is not just a physical voyage but also a metaphorical one, as '
 'the characters confront their fears, suspicions, and desires. The story concludes with the family reaching '
 'their destination, having grown and changed through their experiences on the river.<end of summary>\n'
 '\n'
 'Reasoning: Sentence 1 is supported as the expert summary mentions the Octavia family traveling along the '
 'Malaysia River from Iquitos in Peru to Belem in Brazil. Sentence 2 is supported because the expert summary '
 'mentions the family. Sentence 3 is not supported as the expert summary does not mention the rest of the crew '
 'like the barber Fragoso. Sentence 4 is also not supported because the expert summary does not mention the raft '
 'being loaded with goods for trade. Sentence 5 is not supported as the expert summary does not mention the towns '
 'and villages they encounter. Sentence 6 is supported as the expert summary mentions the beauty and challenges '
 "of the river. Sentence 7 is not supported as the expert summary does not mention the complications of Duncan's "
 "presence. Sentence 8 and 9 are not supported since the expert summary does not mention Benito and Manoel's "
 'suspicions of Duncan. Sentence 10 and 11 are also not supported because the expert summary does not mention the '
 'key locations or the natural phenomena. Sentence 12 is supported as the expert summary mentions the family '
 'navigating the challenges of the river. Sentence 13 is not supported as the expert summary does not mention the '
 'exploration of themes like family, trust, and the clash between tradition and modernity. Sentence 14 is not '
 'supported as the expert summary does not mention the characters confronting their fears, suspicions, and '
 'desires. Sentence 15 is supported as the expert summary says the story concludes with the family reaching their '
 'destination by returning to Iquitos. Therefore, the precision score is 5.\n'
 '\n'
 'Output: {{"precision": 5, "sentence_count": 15}}\n'
 '\n'
 'Now, read the provided summary and expert summary, and evaluate the summary using the rubric. First, think '
 'step-by-step and provide your reasoning and assessment on the answer. Then output your score in the following '
 'json format: {{"precision": 7, "sentence_count": 20}}.\n'
 '\n'
 'Expert summary: <start of summary>{expert_summary}<end of summary>\n'
 '\n'
 'Provided summary: <start of summary>{summary}<end of summary>\n')


def parse_json(text):
    matches = re.findall('\\{.*?\\}', text, re.DOTALL)
    if len(matches) > 0:
        try:
            json.loads(matches[-1])
        except:
            matches = re.findall('(?:```json)(.+)(?:```)', text, re.DOTALL)
            try:
                json.loads(matches[-1])
            except:
                return None
        return json.loads(matches[-1])
    return None
